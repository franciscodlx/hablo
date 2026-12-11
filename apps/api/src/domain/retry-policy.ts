import { nextOpening } from './business-hours.js';
import { type Mission } from './mission.js';

/**
 * Calls that span days (ADR 0021): when nobody could be reached, Hablo tries again later instead of
 * giving up, at business hours where the call rings. Bounded: a few tries, within a few days of the "yes",
 * and every try still passes the outbound policy and its daily limits.
 */
export interface RetryRules {
  /** Tries in total, the first one included. `1`: never retry. */
  readonly maxAttempts: number;
  /** Wait after no answer or voicemail. */
  readonly afterSeconds: number;
  /** Wait after a busy line (theirs, or Hablo at capacity): they will likely be free soon. */
  readonly busySeconds: number;
  /** No try is scheduled later than this after the caller confirmed. */
  readonly horizonHours: number;
}

/** Why a try reached nobody and is worth repeating. Anything else ends the mission. */
const RETRYABLE = new Set(['no-answer', 'busy', 'voicemail', 'hablo-busy']);
const BUSY = new Set(['busy', 'hablo-busy']);

export function isRetryable(reason: string): boolean {
  return RETRYABLE.has(reason);
}

export type RetryDecision = { readonly retry: true; readonly at: Date } | { readonly retry: false };

/**
 * After a try ended with `reason`: when to try again, if at all. `keepsHours`: the call rings at the real
 * place (live mode), so the try waits for its business hours.
 */
export function planRetry(
  mission: Mission,
  reason: string,
  now: Date,
  rules: RetryRules,
  keepsHours: boolean,
): RetryDecision {
  if (!isRetryable(reason) || mission.attempts >= rules.maxAttempts) return { retry: false };
  const wait = (BUSY.has(reason) ? rules.busySeconds : rules.afterSeconds) * 1000;
  const earliest = new Date(now.getTime() + wait);
  const at = keepsHours ? nextOpening(mission.targetPhone, earliest) : earliest;
  return withinHorizon(mission, at, rules) ? { retry: true, at } : { retry: false };
}

/**
 * Before the first try: if the place is closed now, the first try waits for it to open (`null`: call
 * now). Not counted as a try. Gives up (`'too-late'`) if it opens beyond the horizon.
 */
export function planFirstCall(
  mission: Mission,
  now: Date,
  rules: RetryRules,
  keepsHours: boolean,
): Date | 'too-late' | null {
  if (!keepsHours) return null;
  const at = nextOpening(mission.targetPhone, now);
  if (at.getTime() === now.getTime()) return null;
  return withinHorizon(mission, at, rules) ? at : 'too-late';
}

function withinHorizon(mission: Mission, at: Date, rules: RetryRules): boolean {
  const from = Date.parse(mission.confirmedAt ?? mission.createdAt);
  return at.getTime() - from <= rules.horizonHours * 60 * 60 * 1000;
}
