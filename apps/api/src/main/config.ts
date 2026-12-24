import { z } from 'zod';

import { type RetryRules } from '../domain/retry-policy.js';

/** Empty variables count as absent (`MUSE_API_KEY=` in a copied .env). */
const optional = z
  .string()
  .optional()
  .transform((value) => (value === undefined || value.trim() === '' ? undefined : value.trim()));

const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(7310),
  PUBLIC_BASE_URL: z.url().default('http://localhost:7310'),
  /** Express `trust proxy`: who may set X-Forwarded-For. Behind Docker + Cloudflare Tunnel: `loopback, uniquelocal`. */
  TRUST_PROXY: z.string().min(1).default('loopback'),
  /** Seconds a deploy waits for calls in progress to end before stopping (ADR 0016). */
  DRAIN_SECONDS: z.coerce.number().int().min(0).max(600).default(30),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATABASE_PATH: z.string().min(1).default('.data/hablo.db'),

  TWILIO_ACCOUNT_SID: optional,
  TWILIO_AUTH_TOKEN: optional,
  TWILIO_PHONE_NUMBER: optional,
  TWILIO_SIGNATURE: z.enum(['enforce', 'off']).default('enforce'),
  TRANSCRIPTION_LANGUAGE: z.enum(['multi', 'fixed']).default('multi'),
  TTS_PROVIDER: optional,
  TTS_VOICE: optional,

  OUTBOUND_MODE: z.enum(['off', 'simulated', 'demo', 'live']).default('simulated'),
  DEMO_RECEPTIONIST_NUMBER: optional,
  OUTBOUND_ALLOWED_PREFIXES: z
    .string()
    .default('+1,+52')
    .transform((value) =>
      value
        .split(',')
        .map((prefix) => prefix.trim())
        .filter((prefix) => prefix !== ''),
    ),
  OUTBOUND_DAILY_LIMIT: z.coerce.number().int().min(0).max(100).default(5),
  /** Real dials (demo and live) per UTC day across all callers (ADR 0017). */
  OUTBOUND_GLOBAL_DAILY_LIMIT: z.coerce.number().int().min(0).max(1000).default(50),
  /** live: the only callers whose missions dial real targets (E.164, comma-separated). Empty: anyone. */
  LIVE_TRUSTED_CALLERS: z
    .string()
    .default('')
    .transform((value) =>
      value
        .split(',')
        .map((phone) => phone.trim())
        .filter((phone) => phone !== ''),
    )
    .pipe(z.array(z.string().regex(/^\+[1-9]\d{7,14}$/u, 'must be E.164 numbers'))),
  OUTBOUND_RING_SECONDS: z.coerce.number().int().min(5).max(60).default(25),
  OUTBOUND_MACHINE_DETECTION: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
  /** Calls that span days (ADR 0021): tries per mission in total (1: never retry). */
  RETRY_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(5).default(3),
  /** Waits before the next try. Default: seconds in `simulated` (nothing real rings), 30/10 min otherwise. */
  RETRY_AFTER_SECONDS: z.coerce.number().int().min(1).max(86_400).optional(),
  RETRY_BUSY_SECONDS: z.coerce.number().int().min(1).max(86_400).optional(),
  /** No try later than this after the caller said yes. */
  RETRY_HORIZON_HOURS: z.coerce.number().int().min(1).max(168).default(72),
  /** How often scheduled tries are checked. */
  RETRY_POLL_SECONDS: z.coerce.number().int().min(1).max(300).default(15),
  /** Live calls to real places wait for their business hours (weekdays 9:00–17:00 local). */
  OUTBOUND_BUSINESS_HOURS: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
  /** Result summary by SMS when a mission ends (ADR 0012). */
  SMS_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
  /**
   * Record every real call leg on Twilio, two channels (ADR 0027): for filming the demo video only. Off by
   * default; callers are not told, so turn it off again before anyone else calls.
   */
  RECORD_CALLS: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
  /** Where the simulated phone network reaches this server (default: loopback on PORT). */
  SIMULATED_NETWORK_URL: optional,

  // Web (ADR 0014, 0015)
  WEB_DIST: z.string().default('../web/dist'),
  /** Signs live-view keys. Random per boot when empty (keys then die with the process). */
  LIVE_SECRET: optional,
  /** Lets the presenter watch the latest conversation (demo video). At least 16 characters. */
  PRESENTER_KEY: optional,
  /** Voice JS SDK: an API key and a TwiML App whose Voice URL is {PUBLIC_BASE_URL}/twilio/voice. */
  TWILIO_API_KEY_SID: optional,
  TWILIO_API_KEY_SECRET: optional,
  TWILIO_TWIML_APP_SID: optional,
  /** "Call me": the access code judges type on the page. Empty: disabled. */
  CALL_ME_CODE: optional,
  /** Text calls one IP may start per 10 minutes (the E2E suite starts more from one machine). */
  WEB_CALLS_PER_IP: z.coerce.number().int().min(1).max(100).default(5),
  /** "Call me" calls per 24 hours across everyone (ADR 0017). */
  CALL_ME_DAILY_LIMIT: z.coerce.number().int().min(1).max(500).default(30),

  /** Remember returning, verified callers for 90 days (ADR 0019). */
  MEMORY_ENABLED: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),

  MAX_CONCURRENT_CALLS: z.coerce.number().int().min(1).max(100).default(5),
  MAX_CALL_SECONDS: z.coerce.number().int().min(30).max(3600).default(600),

  LLM_PROVIDER: z.enum(['auto', 'muse', 'rules']).default('auto'),
  MUSE_API_KEY: optional,
  MUSE_BASE_URL: z.url().default('https://api.meta.ai/v1'),
  MUSE_MODEL: z.string().min(1).default('muse-spark-1.3'),
  MUSE_REASONING_EFFORT: z.enum(['minimal', 'low', 'medium', 'high']).default('minimal'),
  MUSE_MAX_COMPLETION_TOKENS: z.coerce.number().int().min(50).max(4000).default(400),
});

export type Config = z.infer<typeof schema> & {
  readonly llm: 'muse' | 'rules';
  /** Retry rules resolved from the RETRY_* settings and the mode (ADR 0021). */
  readonly retry: RetryRules;
  /** Calls by typing stay on the simulated network (ADR 0025): their tries come seconds apart. */
  readonly textRetry: RetryRules;
};

export class ConfigError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid configuration:\n- ${problems.join('\n- ')}`);
    this.name = 'ConfigError';
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // An empty variable (`RETRY_BUSY_SECONDS=` copied from .env.example) means "use the default", never 0.
  const present = Object.fromEntries(
    Object.entries(env).filter(([, value]) => value !== undefined && value.trim() !== ''),
  );
  const parsed = schema.safeParse(present);
  if (!parsed.success) {
    throw new ConfigError(parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`));
  }
  const config = parsed.data;
  const llm =
    config.LLM_PROVIDER === 'auto'
      ? config.MUSE_API_KEY === undefined
        ? 'rules'
        : 'muse'
      : config.LLM_PROVIDER;

  const problems: string[] = [];
  if (llm === 'muse' && config.MUSE_API_KEY === undefined)
    problems.push('LLM_PROVIDER=muse needs MUSE_API_KEY');
  // The simulated network signs with a random per-boot token when there is no Twilio account.
  if (
    config.TWILIO_SIGNATURE === 'enforce' &&
    config.TWILIO_AUTH_TOKEN === undefined &&
    config.OUTBOUND_MODE !== 'simulated'
  )
    problems.push(
      'TWILIO_SIGNATURE=enforce needs TWILIO_AUTH_TOKEN (or set TWILIO_SIGNATURE=off for local development)',
    );
  if (config.OUTBOUND_MODE === 'demo' || config.OUTBOUND_MODE === 'live') {
    for (const name of ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_PHONE_NUMBER'] as const)
      if (config[name] === undefined) problems.push(`OUTBOUND_MODE=${config.OUTBOUND_MODE} needs ${name}`);
  }
  if (config.OUTBOUND_MODE === 'demo' && config.DEMO_RECEPTIONIST_NUMBER === undefined)
    problems.push('OUTBOUND_MODE=demo needs DEMO_RECEPTIONIST_NUMBER (a second Twilio number)');
  // Production profiles (ADR 0016): `simulated` is the public showcase (web text calls, no telephony
  // costs); `demo` and `live` place real calls, so real people must hear Muse, never the rule brain.
  if (config.NODE_ENV === 'production') {
    if (config.TWILIO_SIGNATURE !== 'enforce') problems.push('production requires TWILIO_SIGNATURE=enforce');
    if ((config.OUTBOUND_MODE === 'demo' || config.OUTBOUND_MODE === 'live') && llm !== 'muse')
      problems.push(`production with OUTBOUND_MODE=${config.OUTBOUND_MODE} requires Muse (MUSE_API_KEY)`);
    if (!config.PUBLIC_BASE_URL.startsWith('https://'))
      problems.push('production requires an https PUBLIC_BASE_URL');
    if (config.LIVE_SECRET === undefined || config.LIVE_SECRET.length < 32)
      problems.push('production requires LIVE_SECRET (32+ characters) so live links survive restarts');
    if (config.OUTBOUND_MODE === 'live' && config.LIVE_TRUSTED_CALLERS.length === 0)
      problems.push('production with OUTBOUND_MODE=live requires LIVE_TRUSTED_CALLERS (ADR 0017)');
  }
  const simulated = config.OUTBOUND_MODE === 'simulated';
  const retry: RetryRules = {
    maxAttempts: config.RETRY_MAX_ATTEMPTS,
    afterSeconds: config.RETRY_AFTER_SECONDS ?? (simulated ? 30 : 1800),
    busySeconds: config.RETRY_BUSY_SECONDS ?? (simulated ? 15 : 600),
    horizonHours: config.RETRY_HORIZON_HOURS,
  };
  // Real places must not be called again within minutes (ADR 0021).
  if (config.NODE_ENV === 'production' && config.OUTBOUND_MODE === 'live') {
    if (retry.afterSeconds < 600)
      problems.push('production with OUTBOUND_MODE=live requires RETRY_AFTER_SECONDS >= 600');
    if (retry.busySeconds < 300)
      problems.push('production with OUTBOUND_MODE=live requires RETRY_BUSY_SECONDS >= 300');
  }
  const textRetry: RetryRules = simulated ? retry : { ...retry, afterSeconds: 30, busySeconds: 15 };
  if (config.PRESENTER_KEY !== undefined && config.PRESENTER_KEY.length < 16)
    problems.push('PRESENTER_KEY must have at least 16 characters');
  if (config.CALL_ME_CODE !== undefined && config.CALL_ME_CODE.length < 6)
    problems.push('CALL_ME_CODE must have at least 6 characters');
  if (problems.length > 0) throw new ConfigError(problems);

  return { ...config, PUBLIC_BASE_URL: config.PUBLIC_BASE_URL.replace(/\/+$/u, ''), llm, retry, textRetry };
}
