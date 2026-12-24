/**
 * Read-only checks before recording the demo or opening Hablo to judges (ADR 0024): is the deployment
 * healthy and locked down, does it run the way the video needs, and is the Twilio account pointed at it.
 * Every check is a GET (or an unsigned POST that must be refused); nothing changes and no secret is
 * printed: details name settings and paths, never tokens or keys.
 */

export type CheckStatus = 'ok' | 'warn' | 'fail';

export interface Check {
  readonly area: 'env' | 'deployment' | 'server' | 'twilio' | 'muse';
  readonly name: string;
  readonly status: CheckStatus;
  readonly detail: string;
}

export interface PreflightInput {
  /** The public deployment, `https://…`, no trailing slash. */
  readonly base: string;
  readonly presenterKey?: string;
  readonly callMeCode?: string;
  readonly twilio?: {
    readonly accountSid: string;
    readonly authToken: string;
    readonly phoneNumber?: string;
    readonly demoNumber?: string;
    readonly twimlAppSid?: string;
  };
  /** Country codes Hablo may dial (`+1,+52`), for the dialing permissions. */
  readonly allowedPrefixes: readonly string[];
  /** The mode the recording needs (`demo` for the video). */
  readonly expectedMode: 'simulated' | 'demo' | 'live';
  readonly now: Date;
}

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const TWILIO_API = 'https://api.twilio.com/2010-04-01';
const ISO: Readonly<Record<string, string>> = { '+1': 'US', '+52': 'MX' };

interface ServerInfo {
  readonly outboundMode: string;
  readonly llm: string;
  readonly model: string | null;
  readonly sms: boolean;
  readonly memory: boolean;
  /** Absent on servers older than ADR 0027. */
  readonly recording?: boolean;
  readonly businessHours: boolean;
  readonly retry: {
    readonly maxAttempts: number;
    readonly afterSeconds: number;
    readonly busySeconds: number;
  };
  readonly maxConcurrentCalls: number;
}

interface IncomingNumber {
  readonly phone_number: string;
  readonly voice_url: string | null;
  readonly sms_url: string | null;
  readonly capabilities?: { readonly voice?: boolean; readonly sms?: boolean };
}

export async function runPreflight(input: PreflightInput, http: Fetch): Promise<readonly Check[]> {
  const checks: Check[] = [];
  const add = (area: Check['area'], name: string, status: CheckStatus, detail: string): void => {
    checks.push({ area, name, status, detail });
  };
  const get = async (url: string, headers: Record<string, string> = {}): Promise<Response | Error> => {
    try {
      return await http(url, { headers, signal: AbortSignal.timeout(15_000) });
    } catch (error) {
      return error instanceof Error ? error : new Error(String(error));
    }
  };

  // --- The deployment -------------------------------------------------------------------------------
  const { base } = input;
  add('deployment', 'HTTPS', base.startsWith('https://') ? 'ok' : 'fail', base);
  const health = await get(`${base}/healthz`);
  if (health instanceof Error) add('deployment', 'reachable', 'fail', `${base}/healthz: ${health.message}`);
  else if (health.status === 503)
    add('deployment', 'reachable', 'fail', 'draining (a deploy is in progress?)');
  else add('deployment', 'reachable', health.ok ? 'ok' : 'fail', `/healthz → HTTP ${health.status}`);

  const configResponse = await get(`${base}/api/config`);
  if (!(configResponse instanceof Error) && configResponse.ok) {
    const config = (await configResponse.json()) as {
      phoneNumber: string | null;
      voice: boolean;
      callMe: boolean;
      textCalls: boolean;
    };
    const expected = input.twilio?.phoneNumber;
    if (input.expectedMode === 'simulated')
      add('deployment', 'phone number', 'ok', 'not needed in simulated mode');
    else if (config.phoneNumber === null)
      add(
        'deployment',
        'phone number',
        'fail',
        'the server has no TWILIO_PHONE_NUMBER: sync .env (deploy --sync-env)',
      );
    else if (expected !== undefined && config.phoneNumber !== expected)
      add(
        'deployment',
        'phone number',
        'fail',
        `the server shows ${config.phoneNumber}, .env has ${expected}`,
      );
    else add('deployment', 'phone number', 'ok', `${config.phoneNumber} on the page`);
    add(
      'deployment',
      'browser calls',
      config.voice ? 'ok' : 'warn',
      config.voice ? 'Voice JS SDK tokens on' : 'off: set TWILIO_API_KEY_SID/SECRET and TWILIO_TWIML_APP_SID',
    );
    if (input.callMeCode !== undefined)
      add(
        'deployment',
        '"call me"',
        config.callMe ? 'ok' : 'warn',
        config.callMe ? 'on' : 'off on the server',
      );
    add('deployment', 'call by typing', config.textCalls ? 'ok' : 'warn', config.textCalls ? 'on' : 'off');
  } else add('deployment', 'web config', 'fail', '/api/config did not answer');

  const unsigned = await safe(() =>
    http(`${base}/twilio/voice`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'CallSid=CApreflight&From=%2B15550000000',
      signal: AbortSignal.timeout(15_000),
    }),
  );
  if (unsigned instanceof Error) add('deployment', 'signatures', 'fail', unsigned.message);
  else
    add(
      'deployment',
      'signatures',
      unsigned.status === 403 ? 'ok' : 'fail',
      unsigned.status === 403 ? 'unsigned webhooks refused' : `unsigned webhook got HTTP ${unsigned.status}`,
    );

  // --- How the server runs (presenter key) -----------------------------------------------------------
  if (input.presenterKey === undefined)
    add('server', 'settings', 'warn', 'set PRESENTER_KEY in .env to check them');
  else {
    const response = await get(`${base}/api/insights?presenter=${encodeURIComponent(input.presenterKey)}`);
    if (response instanceof Error || !response.ok)
      add('server', 'presenter key', 'fail', 'refused: the server has another PRESENTER_KEY (sync .env)');
    else {
      const server = ((await response.json()) as { server?: ServerInfo }).server;
      if (server === undefined)
        add('server', 'settings', 'warn', 'this deployment predates the check: redeploy');
      else serverChecks(server, input, add);
    }
  }

  // --- The Twilio account ------------------------------------------------------------------------------
  if (input.twilio === undefined)
    add('twilio', 'account', 'warn', 'no TWILIO_ACCOUNT_SID/AUTH_TOKEN in .env');
  else await twilioChecks(input.twilio, input, http, add);
  return checks;
}

function serverChecks(
  server: ServerInfo,
  input: PreflightInput,
  add: (area: Check['area'], name: string, status: CheckStatus, detail: string) => void,
): void {
  add(
    'server',
    'outbound mode',
    server.outboundMode === input.expectedMode ? 'ok' : 'fail',
    `${server.outboundMode} (the recording needs ${input.expectedMode})`,
  );
  const realCalls = server.outboundMode === 'demo' || server.outboundMode === 'live';
  add(
    'server',
    'model',
    server.llm === 'muse' ? 'ok' : realCalls ? 'fail' : 'warn',
    server.llm === 'muse' ? `Muse (${server.model ?? '?'})` : 'rule brain: set MUSE_API_KEY',
  );
  add('server', 'SMS', server.sms ? 'ok' : 'warn', server.sms ? 'on' : 'off: no result or retry texts');
  add('server', 'memory', server.memory ? 'ok' : 'warn', server.memory ? 'on' : 'off: no "welcome back"');
  if (server.recording === true)
    add(
      'server',
      'call recording',
      'warn',
      'on (RECORD_CALLS): for filming only; turn it off before judges call',
    );
  const quick = server.retry.busySeconds <= 120;
  add(
    'server',
    'retries',
    'ok',
    `${String(server.retry.maxAttempts)} tries, busy → ${String(server.retry.busySeconds)} s, no answer → ${String(server.retry.afterSeconds)} s${quick ? '' : ' (set RETRY_BUSY_SECONDS lower to film a retry)'}`,
  );
  add(
    'server',
    'capacity',
    server.maxConcurrentCalls >= 3 ? 'ok' : 'warn',
    `${String(server.maxConcurrentCalls)} calls at once (the demo uses 3: you, the clinic, the consult)`,
  );
}

async function twilioChecks(
  account: NonNullable<PreflightInput['twilio']>,
  input: PreflightInput,
  http: Fetch,
  add: (area: Check['area'], name: string, status: CheckStatus, detail: string) => void,
): Promise<void> {
  const auth = `Basic ${Buffer.from(`${account.accountSid}:${account.authToken}`).toString('base64')}`;
  const twilio = async <T>(url: string): Promise<T | Error> => {
    const response = await safe(() =>
      http(url, { headers: { authorization: auth }, signal: AbortSignal.timeout(15_000) }),
    );
    if (response instanceof Error) return response;
    if (!response.ok) return new Error(`HTTP ${String(response.status)} for ${new URL(url).pathname}`);
    return (await response.json()) as T;
  };
  const api = `${TWILIO_API}/Accounts/${account.accountSid}`;

  const info = await twilio<{ status: string; type: string }>(`${api}.json`);
  if (info instanceof Error) {
    add('twilio', 'account', 'fail', `credentials refused (${info.message})`);
    return;
  }
  add('twilio', 'account', info.status === 'active' ? 'ok' : 'fail', `status ${info.status}`);
  add(
    'twilio',
    'account type',
    info.type === 'Trial' ? 'fail' : 'ok',
    info.type === 'Trial'
      ? 'Trial: calls only reach verified numbers and start with a trial message. Upgrade first.'
      : info.type,
  );

  const number = async (label: string, phone: string | undefined, voicePath: string, smsPath?: string) => {
    if (phone === undefined) {
      add('twilio', label, input.expectedMode === 'simulated' ? 'ok' : 'fail', 'not set in .env');
      return;
    }
    const found = await twilio<{ incoming_phone_numbers: IncomingNumber[] }>(
      `${api}/IncomingPhoneNumbers.json?PhoneNumber=${encodeURIComponent(phone)}`,
    );
    const entry = found instanceof Error ? undefined : found.incoming_phone_numbers[0];
    if (entry === undefined) {
      add('twilio', label, 'fail', `${phone} is not a number of this account`);
      return;
    }
    const voice = `${input.base}${voicePath}`;
    add(
      'twilio',
      `${label} voice`,
      entry.voice_url === voice ? 'ok' : 'fail',
      entry.voice_url === voice
        ? `→ ${voicePath}`
        : `→ ${entry.voice_url ?? '(none)'}: run pnpm twilio:setup --apply`,
    );
    if (smsPath !== undefined) {
      const sms = `${input.base}${smsPath}`;
      const canText = entry.capabilities?.sms !== false;
      add(
        'twilio',
        `${label} texts`,
        !canText ? 'warn' : entry.sms_url === sms ? 'ok' : 'warn',
        !canText
          ? 'this number cannot send texts'
          : entry.sms_url === sms
            ? `→ ${smsPath} (US recipients also need A2P 10DLC)`
            : `→ ${entry.sms_url ?? '(none)'}: replies to texts will not arrive; run pnpm twilio:setup --apply`,
      );
    }
  };
  await number("Hablo's number", account.phoneNumber, '/twilio/voice', '/twilio/sms');
  if (input.expectedMode === 'demo') await number('demo clinic', account.demoNumber, '/twilio/receptionist');

  if (account.twimlAppSid === undefined) add('twilio', 'TwiML App', 'warn', 'none: browser calls are off');
  else {
    const app = await twilio<{ voice_url: string | null }>(`${api}/Applications/${account.twimlAppSid}.json`);
    const wanted = `${input.base}/twilio/voice`;
    add(
      'twilio',
      'TwiML App',
      !(app instanceof Error) && app.voice_url === wanted ? 'ok' : 'fail',
      app instanceof Error ? app.message : `→ ${app.voice_url ?? '(none)'}`,
    );
  }

  for (const prefix of input.allowedPrefixes) {
    const iso = ISO[prefix];
    if (iso === undefined) continue;
    const country = await twilio<{
      low_risk_numbers_enabled: boolean;
      high_risk_special_numbers_enabled: boolean;
      high_risk_tollfraud_numbers_enabled: boolean;
    }>(`https://voice.twilio.com/v1/DialingPermissions/Countries/${iso}`);
    if (country instanceof Error) {
      add('twilio', `dialing ${iso}`, 'warn', country.message);
      continue;
    }
    const risky = country.high_risk_special_numbers_enabled || country.high_risk_tollfraud_numbers_enabled;
    add(
      'twilio',
      `dialing ${iso}`,
      !country.low_risk_numbers_enabled ? 'fail' : risky ? 'warn' : 'ok',
      !country.low_risk_numbers_enabled
        ? 'regular numbers are off: Hablo cannot call there'
        : risky
          ? 'high-risk ranges are on: turn them off (ADR 0017)'
          : 'regular on, high-risk off',
    );
  }

  // What went wrong recently: webhook failures (11200), ConversationRelay errors (64xxx)…
  const since = new Date(input.now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const alerts = await twilio<{ alerts: { error_code: string; log_level: string }[] }>(
    `https://monitor.twilio.com/v1/Alerts?StartDate=${encodeURIComponent(since)}&PageSize=50`,
  );
  if (alerts instanceof Error) add('twilio', 'alerts (24 h)', 'warn', alerts.message);
  else {
    const errors = alerts.alerts.filter((alert) => alert.log_level === 'error');
    const codes = [...new Set(errors.map((alert) => alert.error_code))];
    add(
      'twilio',
      'alerts (24 h)',
      errors.length === 0 ? 'ok' : 'warn',
      errors.length === 0
        ? 'no errors'
        : `${String(errors.length)} errors: ${codes.join(', ')} (see docs/REHEARSAL.md)`,
    );
  }
}

async function safe(run: () => Promise<Response>): Promise<Response | Error> {
  try {
    return await run();
  } catch (error) {
    return error instanceof Error ? error : new Error(String(error));
  }
}

const ICON: Readonly<Record<CheckStatus, string>> = { ok: '✓', warn: '!', fail: '✗' };

/** Human report, grouped by area; the last line says whether to go ahead. */
export function formatChecks(checks: readonly Check[]): string {
  const lines: string[] = [];
  let area = '';
  for (const check of checks) {
    if (check.area !== area) {
      area = check.area;
      lines.push('', area.toUpperCase());
    }
    lines.push(`  ${ICON[check.status]} ${check.name}: ${check.detail}`);
  }
  const failed = checks.filter((check) => check.status === 'fail').length;
  const warned = checks.filter((check) => check.status === 'warn').length;
  lines.push(
    '',
    failed > 0
      ? `✗ Not ready: ${String(failed)} to fix${warned > 0 ? `, ${String(warned)} to look at` : ''}.`
      : warned > 0
        ? `! Ready, with ${String(warned)} to look at.`
        : '✓ Ready to record.',
  );
  return lines.join('\n');
}
