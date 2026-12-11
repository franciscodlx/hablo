import { type LanguageCode } from './language.js';
import { isE164 } from './phone.js';

/**
 * A mission: the phone call Hablo will make on the caller's behalf. It is drafted during the intake call,
 * read back to the caller, and only becomes `confirmed` after an explicit "yes" (ADR 0005).
 */
export type MissionStatus = 'draft' | 'confirmed' | 'cancelled';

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
}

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
  if ([draft.targetName, draft.goal, ...draft.facts, ...draft.limits].some((text) => text.length > MAX_TEXT))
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
  return { ...mission, status: 'cancelled' };
}
