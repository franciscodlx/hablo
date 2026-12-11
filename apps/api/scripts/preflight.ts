/**
 * Before recording the demo, or before opening Hablo to judges (ADR 0024): read-only checks of the
 * deployment, how it runs, and the Twilio account. Nothing is changed; no secret is printed.
 *
 *   pnpm preflight                          # https://hablo.franciscodlx.dev (or PUBLIC_BASE_URL), demo mode
 *   pnpm preflight --mode=live              # the mode the recording needs
 *   pnpm preflight --base=https://…         # another deployment
 *   pnpm preflight --muse                   # also ask Muse one tiny question (a few tokens) and time it
 *
 * Reads TWILIO_*, DEMO_RECEPTIONIST_NUMBER, PRESENTER_KEY, CALL_ME_CODE, OUTBOUND_ALLOWED_PREFIXES and the
 * MUSE_* settings from .env. Exits 1 if anything must be fixed.
 */
import { parseArgs } from 'node:util';

import { MuseLanguageModel } from '../src/infrastructure/llm/muse-language-model.js';
import { productionEnvProblems } from './lib/env-check.js';
import { type Check, formatChecks, runPreflight } from './lib/preflight.js';

const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== '--'),
  options: {
    base: { type: 'string' },
    mode: { type: 'string', default: 'demo' },
    muse: { type: 'boolean', default: false },
  },
});

const env = (name: string): string | undefined => {
  const value = process.env[name]?.trim();
  return value === undefined || value === '' ? undefined : value;
};
const envBase = env('PUBLIC_BASE_URL');
const base = (
  values.base ?? (envBase?.startsWith('https://') === true ? envBase : 'https://hablo.franciscodlx.dev')
).replace(/\/+$/u, '');
const mode = values.mode;
if (mode !== 'simulated' && mode !== 'demo' && mode !== 'live') {
  console.error('--mode must be simulated, demo or live');
  process.exit(1);
}

const sid = env('TWILIO_ACCOUNT_SID');
const token = env('TWILIO_AUTH_TOKEN');
const phoneNumber = env('TWILIO_PHONE_NUMBER');
const demoNumber = env('DEMO_RECEPTIONIST_NUMBER');
const twimlAppSid = env('TWILIO_TWIML_APP_SID');
const presenterKey = env('PRESENTER_KEY');
const callMeCode = env('CALL_ME_CODE');

console.log(`Preflight → ${base} (recording in ${mode} mode). Read-only.`);
// The .env a `deploy --sync-env` would copy: would the production container boot with it?
const envProblems = productionEnvProblems(process.env);
const envChecks: Check[] =
  envProblems.length === 0
    ? [{ area: 'env', name: 'local .env', status: 'ok', detail: 'passes the production checks' }]
    : envProblems.map((problem) => ({
        area: 'env',
        name: 'local .env',
        status: 'fail',
        detail: `${problem} (deploy --sync-env would refuse it)`,
      }));

const checks: Check[] = [
  ...envChecks,
  ...(await runPreflight(
    {
      base,
      expectedMode: mode,
      allowedPrefixes: (env('OUTBOUND_ALLOWED_PREFIXES') ?? '+1,+52')
        .split(',')
        .map((prefix) => prefix.trim()),
      now: new Date(),
      ...(presenterKey === undefined ? {} : { presenterKey }),
      ...(callMeCode === undefined ? {} : { callMeCode }),
      ...(sid === undefined || token === undefined
        ? {}
        : {
            twilio: {
              accountSid: sid,
              authToken: token,
              ...(phoneNumber === undefined ? {} : { phoneNumber }),
              ...(demoNumber === undefined ? {} : { demoNumber }),
              ...(twimlAppSid === undefined ? {} : { twimlAppSid }),
            },
          }),
    },
    fetch,
  )),
];

if (values.muse) checks.push(await museCheck());
console.log(formatChecks(checks));
process.exit(checks.some((check) => check.status === 'fail') ? 1 : 0);

/** One tiny streamed question, timed like a voice turn: the first token is what callers wait for. */
async function museCheck(): Promise<Check> {
  const apiKey = env('MUSE_API_KEY');
  if (apiKey === undefined)
    return { area: 'muse', name: 'answer', status: 'fail', detail: 'no MUSE_API_KEY in .env' };
  const model = new MuseLanguageModel({
    baseUrl: env('MUSE_BASE_URL') ?? 'https://api.meta.ai/v1',
    apiKey,
    model: env('MUSE_MODEL') ?? 'muse-spark-1.3',
    reasoningEffort: 'minimal',
    maxCompletionTokens: 20,
  });
  const started = performance.now();
  let first: number | null = null;
  let text = '';
  try {
    for await (const event of model.respond(
      { system: 'Reply with the single word OK.', messages: [{ role: 'user', text: 'Ready?' }], tools: [] },
      AbortSignal.timeout(15_000),
    )) {
      if (event.type !== 'text') continue;
      first ??= performance.now() - started;
      text += event.delta;
    }
  } catch (error) {
    return {
      area: 'muse',
      name: 'answer',
      status: 'fail',
      detail: error instanceof Error ? error.message : String(error),
    };
  }
  if (first === null) return { area: 'muse', name: 'answer', status: 'fail', detail: 'no words came back' };
  const ms = Math.round(first);
  return {
    area: 'muse',
    name: 'answer',
    status: ms <= 1500 ? 'ok' : 'warn',
    detail: `"${text.trim().slice(0, 20)}", first token in ${String(ms)} ms${ms <= 1500 ? '' : ' (slow for voice)'}`,
  };
}
