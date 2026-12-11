import { describe, expect, it } from 'vitest';

import { ConfigError, loadConfig } from '../../../src/main/config.js';

const problems = (env: NodeJS.ProcessEnv): readonly string[] => {
  try {
    loadConfig(env);
    return [];
  } catch (error) {
    if (error instanceof ConfigError) return error.problems;
    throw error;
  }
};

const twilio = {
  TWILIO_ACCOUNT_SID: 'AC00000000000000000000000000000000',
  TWILIO_AUTH_TOKEN: 'token',
  TWILIO_PHONE_NUMBER: '+15550001111',
};
const production = {
  NODE_ENV: 'production',
  PUBLIC_BASE_URL: 'https://hablo.example.com/',
  LIVE_SECRET: 'x'.repeat(32),
} as const;

describe('loadConfig', () => {
  it('runs locally with no secrets: simulated network, rule brain, signatures from a per-boot token', () => {
    const config = loadConfig({});
    expect(config).toMatchObject({ OUTBOUND_MODE: 'simulated', llm: 'rules', TWILIO_SIGNATURE: 'enforce' });
    expect(config.LIVE_TRUSTED_CALLERS).toEqual([]);
    expect(config.TRUST_PROXY).toBe('loopback');
  });

  it('allows the public showcase in production: simulated, signed, https, a stable live secret', () => {
    const config = loadConfig({ ...production });
    expect(config.PUBLIC_BASE_URL).toBe('https://hablo.example.com');
    expect(config.llm).toBe('rules');
  });

  it('refuses unsafe production setups (ADR 0016, 0017)', () => {
    expect(
      problems({ NODE_ENV: 'production', PUBLIC_BASE_URL: 'http://h', TWILIO_SIGNATURE: 'off' }),
    ).toEqual([
      'production requires TWILIO_SIGNATURE=enforce',
      'production requires an https PUBLIC_BASE_URL',
      'production requires LIVE_SECRET (32+ characters) so live links survive restarts',
    ]);
    expect(
      problems({ ...production, ...twilio, OUTBOUND_MODE: 'live', DEMO_RECEPTIONIST_NUMBER: '+15550002222' }),
    ).toEqual([
      'production with OUTBOUND_MODE=live requires Muse (MUSE_API_KEY)',
      'production with OUTBOUND_MODE=live requires LIVE_TRUSTED_CALLERS (ADR 0017)',
    ]);
    expect(
      problems({
        ...production,
        ...twilio,
        OUTBOUND_MODE: 'live',
        MUSE_API_KEY: 'key',
        LIVE_TRUSTED_CALLERS: '+525512345678, +14155550134',
      }),
    ).toEqual([]);
  });

  it('needs Twilio credentials to place real calls, and validates trusted callers', () => {
    expect(problems({ OUTBOUND_MODE: 'demo' })).toEqual([
      'TWILIO_SIGNATURE=enforce needs TWILIO_AUTH_TOKEN (or set TWILIO_SIGNATURE=off for local development)',
      'OUTBOUND_MODE=demo needs TWILIO_ACCOUNT_SID',
      'OUTBOUND_MODE=demo needs TWILIO_AUTH_TOKEN',
      'OUTBOUND_MODE=demo needs TWILIO_PHONE_NUMBER',
      'OUTBOUND_MODE=demo needs DEMO_RECEPTIONIST_NUMBER (a second Twilio number)',
    ]);
    expect(problems({ LIVE_TRUSTED_CALLERS: '5512345678' })).toEqual([
      'LIVE_TRUSTED_CALLERS.0: must be E.164 numbers',
    ]);
    expect(problems({ PRESENTER_KEY: 'short', CALL_ME_CODE: '123' })).toHaveLength(2);
    expect(problems({ LLM_PROVIDER: 'muse' })).toEqual(['LLM_PROVIDER=muse needs MUSE_API_KEY']);
  });
});
