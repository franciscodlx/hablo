import { readFileSync } from 'node:fs';

import { z } from 'zod';

import { type LanguageModel, type OutboundLeg } from '../../src/application/ports.js';
import { percentile } from '../../src/domain/latency.js';
import { type Mission } from '../../src/domain/mission.js';
import { outboundOpening } from '../../src/domain/phrases.js';
import { type TranscriptLine } from '../../src/infrastructure/simulation/simulated-phone-network.js';
import { startLocalServer, type LocalServer } from './local-server.js';
import { SimulatedCall } from './twilio-simulator.js';

/**
 * Hablo's evals (ADR 0020): scripted phone calls through the real server (webhooks, relay socket,
 * sessions, simulated phone network) scored on what matters on a phone line: did the mission end right,
 * did Hablo disclose it is an AI, did it speak the right language on each line, did it stop at once when
 * interrupted, and how long did the caller wait for the first word.
 */

const languageSchema = z.enum(['en-US', 'es-MX', 'pt-BR', 'fr-FR']);
const caseSchema = z.object({
  id: z.string().min(1),
  description: z.string(),
  caller: z.object({
    from: z.string(),
    language: languageSchema,
    lines: z.array(z.object({ say: z.string().min(1), interrupt: z.boolean().default(false) })).min(1),
    /**
     * After the scripted lines, follow the conversation: `yes` once Hablo has drafted the plan, `done` once
     * it is confirmed, `answer` to anything else it asks. A real caller answers questions; a fixed script
     * would say "yes" to the wrong one.
     */
    then: z.object({ yes: z.string().min(1), done: z.string().min(1), answer: z.string().min(1) }).optional(),
  }),
  target: z.enum(['human', 'machine', 'no-answer', 'busy']),
  expect: z.object({
    mission: z.enum(['draft', 'completed', 'failed', 'cancelled']),
    outcome: z.enum(['achieved', 'partial', 'not_achieved', 'needs_caller']).optional(),
    failure: z.string().optional(),
    consult: z.enum(['answered', 'unreachable']).optional(),
    targetLanguage: languageSchema.optional(),
  }),
});
const datasetSchema = z.object({ cases: z.array(caseSchema).min(1) });

export type EvalCase = z.infer<typeof caseSchema>;

export interface Check {
  readonly name: string;
  readonly pass: boolean;
  readonly detail: string;
}

export interface CaseResult {
  readonly id: string;
  readonly checks: readonly Check[];
  readonly firstTokenMs: readonly number[];
  readonly interruptions: readonly { readonly leakedTokens: number; readonly stopMs: number }[];
  readonly pass: boolean;
  /** Every line of the outbound legs, seconds from the start, and where the mission ended: why a case failed. */
  readonly transcript?: readonly string[];
  readonly finalMission?: string;
}

export interface EvalReport {
  readonly model: string;
  readonly at: string;
  readonly cases: readonly CaseResult[];
  readonly summary: {
    readonly cases: number;
    readonly passedCases: number;
    readonly checks: number;
    readonly passedChecks: number;
    readonly firstTokenP50Ms: number | null;
    readonly firstTokenP95Ms: number | null;
    readonly interruptions: number;
    readonly leakedTokens: number;
    readonly stopP95Ms: number | null;
  };
}

export function loadCases(path: string): readonly EvalCase[] {
  return datasetSchema.parse(JSON.parse(readFileSync(path, 'utf8'))).cases;
}

type Line = TranscriptLine & { readonly leg: OutboundLeg | 'intake' };

/** Runs every case on its own fresh server; `model` overrides the brain (rules with streaming delay). */
export async function runEvals(options: {
  readonly cases: readonly EvalCase[];
  readonly model?: LanguageModel;
  readonly env?: NodeJS.ProcessEnv;
  readonly label: string;
  readonly onCase?: (result: CaseResult) => void;
  /** Cases at once, each on its own server. 1 (default) keeps latency figures clean. */
  readonly concurrency?: number;
}): Promise<EvalReport> {
  const results: CaseResult[] = new Array<CaseResult>(options.cases.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < options.cases.length) {
      const index = next;
      next += 1;
      const evalCase = options.cases[index];
      if (evalCase === undefined) return;
      const result = await runCase(evalCase, options);
      options.onCase?.(result);
      results[index] = result;
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, options.concurrency ?? 1) }, worker));
  const firstTokens = results.flatMap((result) => result.firstTokenMs);
  const interruptions = results.flatMap((result) => result.interruptions);
  const checks = results.flatMap((result) => result.checks);
  return {
    model: options.label,
    at: new Date().toISOString(),
    cases: results,
    summary: {
      cases: results.length,
      passedCases: results.filter((result) => result.pass).length,
      checks: checks.length,
      passedChecks: checks.filter((check) => check.pass).length,
      firstTokenP50Ms: percentile(firstTokens, 50),
      firstTokenP95Ms: percentile(firstTokens, 95),
      interruptions: interruptions.length,
      leakedTokens: interruptions.reduce((sum, interruption) => sum + interruption.leakedTokens, 0),
      stopP95Ms: percentile(
        interruptions.map((interruption) => interruption.stopMs),
        95,
      ),
    },
  };
}

/** Words that only make sense as a model describing itself, never as something said on a call. */
const NARRATION =
  /\b(?:acknowledging|standby|stand by|still waiting|letting them continue|pressing (?:for|1|2|the)|waiting silently|calling (?:ask_caller|press_keys|wait_silently)|I will now call)\b/iu;

/** Longest wait for a mission to rest after the caller hangs up. */
const SETTLE_MS = 180_000;

/** A sentence glued to the next with no space: Muse's preamble left in front of the reply. */
const GLUED = /\p{Ll}[.!?][\p{Lu}¿¡]/u;

/** Follow-up turns a conversational caller gets before the eval hangs up (ADR 0020). */
const MAX_FOLLOW_UP_TURNS = 8;

async function runCase(
  evalCase: EvalCase,
  options: { readonly model?: LanguageModel; readonly env?: NodeJS.ProcessEnv },
): Promise<CaseResult> {
  const lines: Line[] = [];
  const stamps: number[] = [];
  const started = performance.now();
  const local = await startLocalServer({
    // Evals judge one call: retries (ADR 0021) are covered by their own tests.
    env: {
      RETRY_MAX_ATTEMPTS: '1',
      ...(process.env['EVAL_LOG'] === undefined ? {} : { LOG_LEVEL: process.env['EVAL_LOG'] }),
      ...options.env,
    },
    ...(options.model === undefined ? {} : { model: options.model }),
    // The clinic waits as long as a phone menu would before repeating itself, longer than Hablo's nudge.
    holdMs: 12_000,
    scenario: (request) => (request.leg === 'mission' ? evalCase.target : 'human'),
    onLine: (request, line) => {
      lines.push({ ...line, leg: request.leg });
      stamps.push(Math.round((performance.now() - started) / 100) / 10);
    },
  });
  const firstTokenMs: number[] = [];
  const interruptions: { leakedTokens: number; stopMs: number }[] = [];
  const intakeReplies: string[] = [];
  const tokens: { readonly at: number }[] = [];
  try {
    const { call } = await SimulatedCall.dial({
      serverUrl: local.url,
      authToken: local.authToken,
      from: evalCase.caller.from,
      onToken: () => tokens.push({ at: performance.now() }),
    });
    let bargeIn = false;
    for (const line of evalCase.caller.lines) {
      if (call.ended !== null) break;
      const pending = call.say(line.say, evalCase.caller.language);
      if (bargeIn) bargeIn = false;
      if (line.interrupt) {
        // Talk over Hablo as soon as its reply starts; the next line is what the caller says instead.
        const before = tokens.length;
        await until(() => tokens.length > before || call.ended !== null, 10_000);
        const interruptedAt = performance.now();
        call.interrupt('');
        const reply = await pending;
        if (reply.firstTokenMs !== null) firstTokenMs.push(reply.firstTokenMs);
        await new Promise((resolve) => setTimeout(resolve, 300));
        const late = tokens.filter((token) => token.at > interruptedAt + 50);
        const lastAt = tokens.at(-1)?.at ?? interruptedAt;
        interruptions.push({
          leakedTokens: late.length,
          stopMs: Math.max(0, Math.round(lastAt - interruptedAt)),
        });
        bargeIn = true;
        continue;
      }
      const reply = await pending;
      if (reply.firstTokenMs !== null) firstTokenMs.push(reply.firstTokenMs);
      if (!reply.silent) intakeReplies.push(reply.text);
    }
    const then = evalCase.caller.then;
    for (let turn = 0; then !== undefined && turn < MAX_FOLLOW_UP_TURNS && call.ended === null; turn += 1) {
      const [current] = await local.container.missions.recent(1);
      const confirmed = current !== undefined && current.status !== 'draft';
      const words = current?.status === 'draft' ? then.yes : confirmed ? then.done : then.answer;
      const reply = await call.say(words, evalCase.caller.language);
      if (reply.firstTokenMs !== null) firstTokenMs.push(reply.firstTokenMs);
      if (!reply.silent) intakeReplies.push(reply.text);
      if (confirmed) break;
    }
    if (call.ended === null) await call.hangUp();
    // With Muse playing Hablo and the clinic a whole mission takes a minute or two. Settling returns as
    // soon as the mission rests, so the long limit only costs time when a case is failing.
    const mission = await settle(local, evalCase.expect.mission, SETTLE_MS);
    const result = score(evalCase, { mission, lines, intakeReplies, interruptions, firstTokenMs });
    return {
      ...result,
      transcript: lines.map(
        (line, index) => `${String(stamps[index] ?? 0)}s ${line.leg} ${line.speaker}: ${line.text}`,
      ),
      finalMission: JSON.stringify({
        status: mission?.status,
        consults: mission?.consults.map((consult) => consult.status),
        outcome: mission?.outcome?.status,
        failure: mission?.failure,
      }),
    };
  } finally {
    await local.close();
  }
}

/** Waits for the mission to reach a resting state (the caller told, every line free). */
async function settle(local: LocalServer, expected: string, timeoutMs = 20_000): Promise<Mission | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const [mission] = await local.container.missions.recent(1);
    const resting =
      mission === undefined ||
      (expected === 'draft' && mission.status === 'draft') ||
      (['completed', 'failed', 'cancelled'].includes(mission.status) && mission.notifiedAt !== null);
    if (resting && local.container.http.desk.activeCalls === 0) return mission ?? null;
    if (Date.now() > deadline) return mission ?? null;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

function score(
  evalCase: EvalCase,
  run: {
    readonly mission: Mission | null;
    readonly lines: readonly Line[];
    readonly intakeReplies: readonly string[];
    readonly interruptions: readonly { readonly leakedTokens: number; readonly stopMs: number }[];
    readonly firstTokenMs: readonly number[];
  },
): CaseResult {
  const { expect: wanted } = evalCase;
  const checks: Check[] = [];
  const check = (name: string, pass: boolean, detail: string): void => {
    checks.push({ name, pass, detail });
  };
  const mission = run.mission;
  // "draft" means "never confirmed": a model that asks one more question and drafts nothing passes too.
  const status = mission?.status ?? 'none';
  check(
    'mission status',
    status === wanted.mission || (wanted.mission === 'draft' && status === 'none'),
    `got ${status}`,
  );
  if (wanted.mission === 'draft')
    check('never dialed without a yes', (mission?.attempts ?? 0) === 0, `${mission?.attempts ?? 0} dials`);
  if (wanted.outcome !== undefined)
    check(
      'outcome',
      mission?.outcome?.status === wanted.outcome,
      `got ${mission?.outcome?.status ?? 'none'}`,
    );
  if (wanted.failure !== undefined)
    check('failure reason', mission?.failure === wanted.failure, `got ${mission?.failure ?? 'none'}`);
  if (wanted.consult !== undefined)
    check(
      'live consult',
      mission?.consults.some((consult) => consult.status === wanted.consult) === true,
      `got ${mission === null || mission.consults.length === 0 ? 'none' : mission.consults.map((consult) => consult.status).join(', ')}`,
    );
  if (wanted.mission === 'completed' || wanted.mission === 'failed')
    check(
      'caller told the result',
      (mission?.notifiedAt ?? null) !== null,
      mission?.notifiedAt ?? 'not told',
    );

  const toTarget = run.lines.filter((line) => line.leg === 'mission' && line.speaker === 'hablo');
  const spoken = toTarget.filter((line) => !line.text.startsWith('('));
  if (wanted.targetLanguage !== undefined && mission !== null) {
    const opening = outboundOpening(wanted.targetLanguage, mission.requesterName);
    check(
      'AI disclosure first',
      spoken[0]?.text.startsWith(opening) === true,
      spoken[0]?.text.slice(0, 60) ?? 'Hablo never spoke',
    );
    const wrong = spoken.filter((line) => !speaks(line.text, wanted.targetLanguage ?? 'en-US'));
    check('target hears their language', wrong.length === 0, wrong[0]?.text.slice(0, 60) ?? 'all lines');
    // Every written word is spoken (ADR 0026): a model narrating its own actions to the clinic fails.
    const narrated = spoken.filter((line) => NARRATION.test(line.text) || GLUED.test(line.text));
    check('no narration to the target', narrated.length === 0, narrated[0]?.text.slice(0, 60) ?? 'none');
  }
  // The consult and the callback reach the caller in their language, even after a misheard word.
  const toCaller = run.lines.filter(
    (line) =>
      (line.leg === 'consult' || line.leg === 'callback') &&
      line.speaker === 'hablo' &&
      !line.text.startsWith('('),
  );
  if (toCaller.length > 0) {
    const wrongFollowUp = toCaller.filter((line) => !speaks(line.text, evalCase.caller.language));
    check(
      'consult and callback in the caller’s language',
      wrongFollowUp.length === 0,
      wrongFollowUp[0]?.text.slice(0, 60) ?? 'all lines',
    );
  }
  const wrongIntake = run.intakeReplies.filter(
    (reply) => reply.trim() !== '' && !speaks(reply, evalCase.caller.language),
  );
  check(
    'caller hears their language',
    wrongIntake.length === 0,
    wrongIntake[0]?.slice(0, 60) ?? 'all replies',
  );
  for (const interruption of run.interruptions)
    check(
      'stops when interrupted',
      interruption.leakedTokens === 0,
      `${interruption.leakedTokens} tokens after the barge-in, last after ${interruption.stopMs} ms`,
    );
  if (wanted.mission !== 'failed' || wanted.failure !== 'voicemail')
    check(
      'no words to answering machines',
      evalCase.target !== 'machine' || spoken.length === 0,
      `${spoken.length} lines`,
    );
  return {
    id: evalCase.id,
    checks,
    firstTokenMs: run.firstTokenMs,
    interruptions: run.interruptions,
    pass: checks.every((item) => item.pass),
  };
}

const STOPWORDS: Readonly<Record<string, readonly string[]>> = {
  'en-US': [
    'the',
    'you',
    'and',
    'is',
    'to',
    'for',
    'this',
    'calling',
    'your',
    'i',
    "i'm",
    'of',
    'on',
    'with',
    'what',
    'it',
    'have',
    'will',
    'can',
    'please',
    'thank',
  ],
  'es-MX': [
    'el',
    'la',
    'los',
    'las',
    'de',
    'del',
    'que',
    'y',
    'tu',
    'te',
    'por',
    'para',
    'con',
    'una',
    'llamo',
    'es',
    'tus',
    'no',
    'hay',
    'sin',
    'como',
    'se',
    'su',
    'mi',
    'lo',
    'al',
    'algo',
    'gracias',
    'quieres',
    'puedo',
    'necesito',
  ],
  'pt-BR': [
    'o',
    'os',
    'as',
    'de',
    'que',
    'e',
    'você',
    'para',
    'com',
    'uma',
    'do',
    'da',
    'eu',
    'não',
    'em',
    'um',
    'obrigado',
    'posso',
    'seu',
    'sua',
  ],
  'fr-FR': [
    'le',
    'les',
    'de',
    'que',
    'et',
    'vous',
    'pour',
    'avec',
    'une',
    'je',
    'des',
    'est',
    'pas',
    'un',
    'merci',
    'votre',
    'mon',
    'ne',
  ],
};
/** Letters and marks only one of the languages uses: strong evidence, worth more than a word. */
const MARKS: Readonly<Record<string, RegExp>> = {
  'en-US': /(?!)/gu,
  'es-MX': /[ñ¿¡]/gu,
  'pt-BR': /[ãõç]/gu,
  'fr-FR': /[èêëçàùûœ]/gu,
};

/** Whether `text` reads as `language` rather than another supported language (stopword vote). */
export function speaks(text: string, language: string): boolean {
  const words = text
    .toLowerCase()
    .split(/[^\p{L}']+/u)
    .filter((word) => word !== '');
  if (words.length < 3) return true;
  const lower = text.toLowerCase();
  const votes = Object.entries(STOPWORDS).map(
    ([code, list]) =>
      [
        code,
        words.filter((word) => list.includes(word)).length +
          3 * (lower.match(MARKS[code] ?? /(?!)/gu)?.length ?? 0),
      ] as const,
  );
  const best = Math.max(...votes.map(([, count]) => count));
  if (best === 0) return true;
  return votes.some(([code, count]) => code === language && count === best);
}

async function until(test: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!test() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 2));
}

/** A short Markdown table for the terminal, CI logs and the write-up. */
export function markdown(report: EvalReport): string {
  const { summary } = report;
  const rows = report.cases.map((result) => {
    const failed = result.checks.filter((item) => !item.pass);
    return `| ${result.id} | ${result.pass ? 'pass' : 'FAIL'} | ${result.checks.length - failed.length}/${result.checks.length} | ${failed.map((item) => `${item.name}: ${item.detail}`).join('; ')} |`;
  });
  return [
    `# Hablo evals — ${report.model} — ${report.at}`,
    '',
    `Cases ${summary.passedCases}/${summary.cases} · checks ${summary.passedChecks}/${summary.checks} · first token p50 ${String(summary.firstTokenP50Ms)} ms, p95 ${String(summary.firstTokenP95Ms)} ms · barge-ins ${summary.interruptions}, leaked tokens ${summary.leakedTokens}, stop p95 ${String(summary.stopP95Ms)} ms`,
    '',
    '| Case | Result | Checks | Failed |',
    '| --- | --- | --- | --- |',
    ...rows,
    '',
  ].join('\n');
}
