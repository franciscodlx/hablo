import { type LanguageCode } from './language.js';
import { isE164 } from './phone.js';

/**
 * A mission: the phone call Hablo makes on the caller's behalf. It is drafted during the intake call,
 * read back to the caller, and only becomes `confirmed` after an explicit "yes" (ADR 0005). Then Hablo
 * dials the target (`calling`) and the call ends `completed` with an outcome, or `failed` (ADR 0009).
 *
 *   draft ──confirm──▶ confirmed ──dial──▶ calling ──outcome──▶ completed
 *     │                    │                  ├──no answer/busy/voicemail──▶ failed
 *     └──────cancel────────┴──▶ cancelled      └──…with tries left──▶ scheduled ──due──▶ calling
 *
 * A call that cannot reach anyone yet (no answer, busy, voicemail, or the place is closed) is `scheduled`
 * for another try at business hours, up to a limit (ADR 0021).
 */
export type MissionStatus =
  'draft' | 'confirmed' | 'scheduled' | 'calling' | 'completed' | 'failed' | 'cancelled';

/** How the outbound call went, reported by the agent that made it. */
export type OutcomeStatus = 'achieved' | 'partial' | 'not_achieved' | 'needs_caller';

export interface MissionOutcome {
  readonly status: OutcomeStatus;
  /** One or two sentences, in English ("Booked Tuesday 9 AM with Dr. Lee"). */
  readonly summary: string;
  /** The same, in the caller's language: read on the callback and sent by SMS (ADR 0012). */
  readonly callerSummary: string;
  /** Concrete facts obtained: dates, prices, confirmation numbers, what they asked for. */
  readonly details: readonly string[];
}

export interface MissionDraft {
  /** Who Hablo will call, as the caller named them ("Dr. Lee's clinic", "my landlord Mark"). */
  readonly targetName: string;
  readonly targetPhone: string;
  /** Language spoken on the outbound call. */
  readonly targetLanguage: LanguageCode;
  /** What must be achieved, in one sentence ("Book a check-up next week, mornings only"). */
  readonly goal: string;
  /** Facts Hablo may share on the call (name, date of birth, availability…). */
  readonly facts: readonly string[];
  /** Things Hablo must never agree to or disclose without calling the caller back. */
  readonly limits: readonly string[];
  /** The name Hablo gives when it says on whose behalf it calls. */
  readonly requesterName?: string;
}

export interface Mission extends MissionDraft {
  readonly id: string;
  readonly callSid: string;
  /** The caller, who receives the result: by callback in their own language. */
  readonly requesterPhone: string;
  readonly requesterLanguage: LanguageCode;
  readonly status: MissionStatus;
  readonly createdAt: string;
  readonly confirmedAt: string | null;
  /** Outbound call attempts so far, and the current one. */
  readonly attempts: number;
  readonly outboundCallSid: string | null;
  readonly lastDialedAt: string | null;
  readonly outcome: MissionOutcome | null;
  /** Why the call could not be made or completed (`no-answer`, `busy`, `voicemail`, `blocked: …`). */
  readonly failure: string | null;
  readonly finishedAt: string | null;
  /** Questions Hablo asked the caller during the mission call (ADR 0011). */
  readonly consults: readonly Consult[];
  /** When the caller was told the result (callback + SMS, ADR 0012); `null` until then. */
  readonly notifiedAt: string | null;
  /** The intake came from a verified caller ID: the result may go to their memory (ADR 0019). */
  readonly rememberCaller?: boolean;
  /** When a `scheduled` mission is dialed again (ADR 0021); absent otherwise. */
  readonly nextAttemptAt?: string;
  /**
   * A time the caller chose for the next try (ADR 0022): it is kept even outside the default business
   * hours. Cleared once that try is dialed.
   */
  readonly chosenAt?: string;
}

export interface Consult {
  readonly question: string;
  readonly answer: string | null;
  /** `asked` → `answered` | `unreachable`. */
  readonly status: 'asked' | 'answered' | 'unreachable';
  readonly askedAt: string;
  /**
   * The consult call carrying this question (ADR 0026). The end of an earlier consult call, or its late
   * status, must not settle a newer question.
   */
  readonly callSid?: string;
}

const MAX_CONSULTS = 2;

export class MissionError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid mission: ${problems.join('; ')}`);
    this.name = 'MissionError';
  }
}

const MAX_TEXT = 300;
const MAX_ITEMS = 10;

/** Validates a draft. Problems are phrased for the model, which fixes them by asking the caller. */
export function validateDraft(draft: MissionDraft): readonly string[] {
  const problems: string[] = [];
  if (draft.targetName.trim() === '') problems.push('targetName is required: ask who to call');
  if (!isE164(draft.targetPhone))
    problems.push('targetPhone must be a full international number with country code, like +15551234567');
  if (draft.goal.trim().length < 5) problems.push('goal is required: ask what the call should achieve');
  if (
    [draft.targetName, draft.goal, draft.requesterName ?? '', ...draft.facts, ...draft.limits].some(
      (text) => text.length > MAX_TEXT,
    )
  )
    problems.push(`each text must be at most ${MAX_TEXT} characters`);
  if (draft.facts.length > MAX_ITEMS || draft.limits.length > MAX_ITEMS)
    problems.push(`at most ${MAX_ITEMS} facts and ${MAX_ITEMS} limits`);
  return problems;
}

export function draftMission(input: {
  readonly id: string;
  readonly callSid: string;
  readonly requesterPhone: string;
  readonly requesterLanguage: LanguageCode;
  readonly draft: MissionDraft;
  readonly now: Date;
  readonly rememberCaller?: boolean;
}): Mission {
  const problems = validateDraft(input.draft);
  if (problems.length > 0) throw new MissionError(problems);
  return {
    ...input.draft,
    targetName: input.draft.targetName.trim(),
    goal: input.draft.goal.trim(),
    id: input.id,
    callSid: input.callSid,
    requesterPhone: input.requesterPhone,
    requesterLanguage: input.requesterLanguage,
    status: 'draft',
    createdAt: input.now.toISOString(),
    confirmedAt: null,
    attempts: 0,
    outboundCallSid: null,
    lastDialedAt: null,
    outcome: null,
    failure: null,
    finishedAt: null,
    consults: [],
    notifiedAt: null,
    ...(input.rememberCaller === true ? { rememberCaller: true } : {}),
  };
}

/** A new draft replaces the previous one of the same call, keeping its identity. */
export function reviseMission(mission: Mission, draft: MissionDraft): Mission {
  if (mission.status !== 'draft') throw new MissionError([`a ${mission.status} mission cannot be changed`]);
  const problems = validateDraft(draft);
  if (problems.length > 0) throw new MissionError(problems);
  return { ...mission, ...draft, targetName: draft.targetName.trim(), goal: draft.goal.trim() };
}

export function confirmMission(mission: Mission, now: Date): Mission {
  if (mission.status === 'confirmed') return mission;
  if (mission.status !== 'draft') throw new MissionError([`a ${mission.status} mission cannot be confirmed`]);
  return { ...mission, status: 'confirmed', confirmedAt: now.toISOString() };
}

export function cancelMission(mission: Mission): Mission {
  if (mission.status === 'cancelled') return mission;
  if (mission.status !== 'draft' && mission.status !== 'confirmed' && mission.status !== 'scheduled')
    throw new MissionError([`a ${mission.status} mission cannot be cancelled`]);
  const { nextAttemptAt: _dropped, chosenAt: _chosen, ...rest } = mission;
  return { ...rest, status: 'cancelled' };
}

/** Hablo starts dialing the target: the first try, or a scheduled one. */
export function startCalling(mission: Mission, now: Date): Mission {
  if (mission.status !== 'confirmed' && mission.status !== 'scheduled')
    throw new MissionError([`a ${mission.status} mission cannot be dialed`]);
  const { nextAttemptAt: _dropped, chosenAt: _chosen, ...rest } = mission;
  return {
    ...rest,
    status: 'calling',
    attempts: mission.attempts + 1,
    outboundCallSid: null,
    lastDialedAt: now.toISOString(),
  };
}

/** The carrier accepted the outbound call. */
export function attachOutboundCall(mission: Mission, callSid: string): Mission {
  if (mission.status !== 'calling') throw new MissionError([`a ${mission.status} mission has no call`]);
  return { ...mission, outboundCallSid: callSid };
}

const MAX_DETAILS = 10;

/** The agent reports how the call went. It may refine its report until the call ends. */
export function recordOutcome(mission: Mission, outcome: MissionOutcome, now: Date): Mission {
  if (mission.status !== 'calling' && mission.status !== 'completed')
    throw new MissionError([`a ${mission.status} mission cannot record an outcome`]);
  const summary = outcome.summary.trim();
  if (summary === '') throw new MissionError(['summary is required']);
  const callerSummary = outcome.callerSummary.trim() === '' ? summary : outcome.callerSummary.trim();
  return {
    ...mission,
    status: 'completed',
    outcome: {
      status: outcome.status,
      summary: summary.slice(0, MAX_TEXT),
      callerSummary: callerSummary.slice(0, MAX_TEXT),
      details: outcome.details.slice(0, MAX_DETAILS).map((detail) => detail.slice(0, MAX_TEXT)),
    },
    failure: null,
    finishedAt: now.toISOString(),
  };
}

/** The call could not be made or ended without an outcome. A completed mission keeps its outcome. */
export function failMission(mission: Mission, reason: string, now: Date): Mission {
  if (mission.status === 'completed' || mission.status === 'failed') return mission;
  if (mission.status !== 'calling' && mission.status !== 'confirmed' && mission.status !== 'scheduled')
    throw new MissionError([`a ${mission.status} mission cannot fail`]);
  const { nextAttemptAt: _dropped, chosenAt: _chosen, ...rest } = mission;
  return { ...rest, status: 'failed', failure: reason, finishedAt: now.toISOString() };
}

/**
 * Nobody could be reached yet (`reason`: `no-answer`, `busy`, `voicemail`, `closed`…): try again at
 * `at` (ADR 0021). The reason stays in `failure` so the caller can be told why.
 */
export function scheduleRetry(mission: Mission, reason: string, at: Date): Mission {
  if (mission.status !== 'calling' && mission.status !== 'confirmed' && mission.status !== 'scheduled')
    throw new MissionError([`a ${mission.status} mission cannot be scheduled`]);
  return {
    ...mission,
    status: 'scheduled',
    failure: reason,
    outboundCallSid: null,
    nextAttemptAt: at.toISOString(),
  };
}

/** A scheduled mission whose time has come. */
export function isDue(mission: Mission, now: Date): boolean {
  return (
    mission.status === 'scheduled' &&
    mission.nextAttemptAt !== undefined &&
    Date.parse(mission.nextAttemptAt) <= now.getTime()
  );
}

/** Hablo puts the target on hold and asks the caller a question (ADR 0011). One open question at a time. */
export function askCaller(mission: Mission, question: string, now: Date): Mission {
  if (mission.status !== 'calling') throw new MissionError([`a ${mission.status} mission cannot consult`]);
  const text = question.trim();
  if (text === '') throw new MissionError(['question is required']);
  if (mission.consults.some((consult) => consult.status === 'asked'))
    throw new MissionError(['a question is already waiting for the caller']);
  if (mission.consults.length >= MAX_CONSULTS)
    throw new MissionError([`at most ${MAX_CONSULTS} questions per call: decide or report needs_caller`]);
  return {
    ...mission,
    consults: [
      ...mission.consults,
      { question: text.slice(0, MAX_TEXT), answer: null, status: 'asked', askedAt: now.toISOString() },
    ],
  };
}

/** The open question got an answer, or the caller could not be reached (`answer` null). */
export function settleConsult(mission: Mission, answer: string | null): Mission {
  const index = mission.consults.findIndex((consult) => consult.status === 'asked');
  if (index < 0) throw new MissionError(['there is no open question']);
  const text = answer?.trim() ?? '';
  const consults = mission.consults.map((consult, at) =>
    at === index
      ? {
          ...consult,
          answer: text === '' ? null : text.slice(0, MAX_TEXT),
          status: text === '' ? ('unreachable' as const) : ('answered' as const),
        }
      : consult,
  );
  return { ...mission, consults };
}

export function openConsult(mission: Mission): Consult | null {
  return mission.consults.find((consult) => consult.status === 'asked') ?? null;
}

/** The open question is being carried by the consult call `callSid`. */
export function attachConsultCall(mission: Mission, callSid: string): Mission {
  return {
    ...mission,
    consults: mission.consults.map((consult) =>
      consult.status === 'asked' ? { ...consult, callSid } : consult,
    ),
  };
}

/**
 * Whether an event of the consult call `callSid` concerns the open question: always when either side
 * does not know its call, never when the open question rides on another call.
 */
export function consultCallMatches(consult: Consult, callSid: string | undefined): boolean {
  return callSid === undefined || consult.callSid === undefined || consult.callSid === callSid;
}

/** The mission is over (completed or failed) and the caller has not been told yet. */
export function needsNotification(mission: Mission): boolean {
  return (mission.status === 'completed' || mission.status === 'failed') && mission.notifiedAt === null;
}

export function markNotified(mission: Mission, now: Date): Mission {
  return { ...mission, notifiedAt: now.toISOString() };
}

/**
 * The caller chose when the call should be made (ADR 0022): on a draft, the first try waits for it; on a
 * scheduled mission, it replaces the next try. `failure` then says it waits at the caller's request.
 */
export function chooseCallTime(mission: Mission, at: Date): Mission {
  if (mission.status === 'draft') return { ...mission, chosenAt: at.toISOString() };
  if (mission.status !== 'scheduled')
    throw new MissionError([`a ${mission.status} mission cannot be moved: it is not waiting`]);
  return { ...mission, failure: 'requested', nextAttemptAt: at.toISOString(), chosenAt: at.toISOString() };
}

/** Calls of this caller that are waiting for a later try: they can still be moved or cancelled. */
export function isPending(mission: Mission): boolean {
  return mission.status === 'scheduled';
}
