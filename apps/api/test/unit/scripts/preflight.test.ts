import { describe, expect, it } from 'vitest';

import { productionEnvProblems } from '../../../scripts/lib/env-check.js';
import { type Check, type Fetch, formatChecks, runPreflight } from '../../../scripts/lib/preflight.js';

const BASE = 'https://hablo.example.com';
const SID = 'AC0123456789abcdef0123456789abcdef';

interface Route {
  readonly status?: number;
  readonly body?: unknown;
}

/** Answers by URL prefix (longest first) and records what was asked: method, URL, headers. */
function fakeFetch(routes: Readonly<Record<string, Route>>) {
  const seen: { method: string; url: string; auth: string | null }[] = [];
  const http: Fetch = (url, init) => {
    const headers = new Headers(init?.headers);
    seen.push({ method: init?.method ?? 'GET', url, auth: headers.get('authorization') });
    const key = Object.keys(routes)
      .filter((prefix) => url.startsWith(prefix))
      .sort((a, b) => b.length - a.length)[0];
    if (key === undefined) return Promise.reject(new Error(`no route for ${url}`));
    const route = routes[key]!;
    return Promise.resolve(new Response(JSON.stringify(route.body ?? {}), { status: route.status ?? 200 }));
  };
  return { http, seen };
}

const healthy: Readonly<Record<string, Route>> = {
  [`${BASE}/healthz`]: { body: { status: 'ok' } },
  [`${BASE}/api/config`]: {
    body: { phoneNumber: '+15550001111', voice: true, callMe: true, textCalls: false },
  },
  [`${BASE}/twilio/voice`]: { status: 403 },
  [`${BASE}/api/insights`]: {
    body: {
      server: {
        outboundMode: 'demo',
        llm: 'muse',
        model: 'muse-spark-1.3',
        sms: true,
        memory: true,
        businessHours: true,
        retry: { maxAttempts: 3, afterSeconds: 60, busySeconds: 30 },
        maxConcurrentCalls: 5,
      },
    },
  },
  [`https://api.twilio.com/2010-04-01/Accounts/${SID}.json`]: { body: { status: 'active', type: 'Full' } },
  [`https://api.twilio.com/2010-04-01/Accounts/${SID}/IncomingPhoneNumbers.json?PhoneNumber=%2B15550001111`]:
    {
      body: {
        incoming_phone_numbers: [
          {
            phone_number: '+15550001111',
            voice_url: `${BASE}/twilio/voice`,
            sms_url: `${BASE}/twilio/sms`,
            capabilities: { voice: true, sms: true },
          },
        ],
      },
    },
  [`https://api.twilio.com/2010-04-01/Accounts/${SID}/IncomingPhoneNumbers.json?PhoneNumber=%2B15550002222`]:
    {
      body: {
        incoming_phone_numbers: [
          { phone_number: '+15550002222', voice_url: `${BASE}/twilio/receptionist`, sms_url: null },
        ],
      },
    },
  [`https://api.twilio.com/2010-04-01/Accounts/${SID}/Applications/AP1.json`]: {
    body: { voice_url: `${BASE}/twilio/voice` },
  },
  'https://voice.twilio.com/v1/DialingPermissions/Countries/': {
    body: {
      low_risk_numbers_enabled: true,
      high_risk_special_numbers_enabled: false,
      high_risk_tollfraud_numbers_enabled: false,
    },
  },
  'https://monitor.twilio.com/v1/Alerts': { body: { alerts: [] } },
};

const input = {
  base: BASE,
  presenterKey: 'presenter-key-123456',
  callMeCode: 'abc123',
  twilio: {
    accountSid: SID,
    authToken: 'secret-token-value',
    phoneNumber: '+15550001111',
    demoNumber: '+15550002222',
    twimlAppSid: 'AP1',
  },
  allowedPrefixes: ['+1', '+52'],
  expectedMode: 'demo' as const,
  now: new Date('2026-12-11T18:00:00Z'),
};

const failing = (checks: readonly Check[]) =>
  checks.filter((check) => check.status === 'fail').map((check) => `${check.area}/${check.name}`);

describe('pnpm preflight (ADR 0024)', () => {
  it('says ready when the deployment and the account are set for the recording', async () => {
    const { http, seen } = fakeFetch(healthy);
    const checks = await runPreflight(input, http);
    expect(failing(checks)).toEqual([]);
    expect(checks.filter((check) => check.status === 'warn').map((check) => check.name)).toEqual([
      'call by typing',
    ]);
    expect(formatChecks(checks)).toMatch(/! Ready, with 1 to look at\.$/u);
    // Read-only: GETs, plus one unsigned POST that must be refused.
    expect(seen.filter((call) => call.method !== 'GET').map((call) => call.url)).toEqual([
      `${BASE}/twilio/voice`,
    ]);
    // Twilio credentials only go to Twilio.
    expect(seen.filter((call) => call.auth !== null).every((call) => call.url.includes('twilio.com'))).toBe(
      true,
    );
    expect(formatChecks(checks)).not.toContain('secret-token-value');
  });

  it('catches what would ruin a recording', async () => {
    const { http } = fakeFetch({
      ...healthy,
      [`${BASE}/healthz`]: { status: 502 },
      [`${BASE}/twilio/voice`]: { status: 200 },
      [`${BASE}/api/config`]: { body: { phoneNumber: null, voice: false, callMe: false, textCalls: true } },
      [`${BASE}/api/insights`]: {
        body: {
          server: {
            outboundMode: 'simulated',
            llm: 'rules',
            model: null,
            sms: false,
            memory: true,
            businessHours: true,
            retry: { maxAttempts: 3, afterSeconds: 1800, busySeconds: 600 },
            maxConcurrentCalls: 2,
          },
        },
      },
      [`https://api.twilio.com/2010-04-01/Accounts/${SID}.json`]: {
        body: { status: 'active', type: 'Trial' },
      },
      'https://monitor.twilio.com/v1/Alerts': {
        body: {
          alerts: [
            { error_code: '11200', log_level: 'error' },
            { error_code: '64107', log_level: 'error' },
          ],
        },
      },
    });
    const checks = await runPreflight(input, http);
    expect(failing(checks)).toEqual([
      'deployment/reachable',
      'deployment/phone number',
      'deployment/signatures',
      'server/outbound mode',
      'twilio/account type',
    ]);
    const detail = (name: string) => checks.find((check) => check.name === name)?.detail ?? '';
    expect(detail('alerts (24 h)')).toBe('2 errors: 11200, 64107 (see docs/REHEARSAL.md)');
    expect(detail('retries')).toContain('set RETRY_BUSY_SECONDS lower to film a retry');
    expect(formatChecks(checks)).toMatch(/✗ Not ready: 5 to fix/u);
  });

  it('flags webhooks pointed elsewhere, a wrong presenter key and missing credentials', async () => {
    const { http } = fakeFetch({
      ...healthy,
      [`${BASE}/api/insights`]: { status: 403 },
      [`https://api.twilio.com/2010-04-01/Accounts/${SID}/IncomingPhoneNumbers.json?PhoneNumber=%2B15550001111`]:
        {
          body: {
            incoming_phone_numbers: [
              { phone_number: '+15550001111', voice_url: 'https://old.example.com/voice', sms_url: null },
            ],
          },
        },
    });
    const checks = await runPreflight(input, http);
    expect(failing(checks)).toEqual(['server/presenter key', "twilio/Hablo's number voice"]);
    expect(checks.find((check) => check.name === "Hablo's number texts")?.status).toBe('warn');

    const bare = await runPreflight({ ...input, twilio: undefined, presenterKey: undefined }, http);
    expect(bare.find((check) => check.area === 'twilio')?.status).toBe('warn');
  });

  it('reports unreachable hosts instead of crashing', async () => {
    const { http } = fakeFetch({});
    const checks = await runPreflight({ ...input, twilio: undefined }, http);
    expect(failing(checks)).toContain('deployment/reachable');
  });
});

describe('production .env check (ADR 0024)', () => {
  it('names what the production container would refuse, never the values', () => {
    const problems = productionEnvProblems({ OUTBOUND_MODE: 'simulated', LIVE_SECRET: 'short' });
    expect(problems).toEqual([
      'production requires LIVE_SECRET (32+ characters) so live links survive restarts',
    ]);
    expect(productionEnvProblems({ OUTBOUND_MODE: 'simulated', LIVE_SECRET: 'x'.repeat(64) })).toEqual([]);
    expect(productionEnvProblems({ OUTBOUND_MODE: 'demo', LIVE_SECRET: 'x'.repeat(64) }).join(' ')).toContain(
      'OUTBOUND_MODE=demo needs TWILIO_ACCOUNT_SID',
    );
  });
});

describe('eval language check (ADR 0026)', () => {
  it('reads the language from words and from marks only one language uses', async () => {
    const { speaks } = await import('../../../scripts/lib/evals.js');
    expect(
      speaks('¿Hay algo que no deba aceptar sin preguntarte primero, como pagos o contratos?', 'es-MX'),
    ).toBe(true);
    expect(
      speaks("Hi Amador, it's Hablo. I'm on the line with Sunrise clinic and they need something.", 'es-MX'),
    ).toBe(false);
    expect(speaks('Olá, aqui é o Hablo. Você pode me dizer sua data de nascimento?', 'pt-BR')).toBe(true);
    expect(speaks('Bonjour, ici Hablo. Pouvez-vous me donner votre date de naissance ?', 'fr-FR')).toBe(true);
  });
});
