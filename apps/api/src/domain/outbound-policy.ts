import { type Mission } from './mission.js';
import { isHabloClient, isHighRiskDestination, isTextClient } from './phone.js';

/**
 * Who Hablo may dial (ADR 0009). Every outbound call costs money and reaches a real person, so the rules
 * are checked in code before any call is placed:
 *
 * - `simulated`: nothing leaves the server; the simulated phone network answers.
 * - `demo`: every mission is dialed to the built-in demo receptionist, whatever the target.
 * - `live`: the real target, only in allowed country codes, never the caller or Hablo itself, and at
 *   most `dailyLimit` dials per caller per day.
 *
 * Calls by typing (ADR 0025) stay on the simulated network in every mode: their target is dialed as is,
 * nothing leaves the server, and they count toward no limit.
 *
 * Production adds toll-fraud guards (ADR 0017): high-risk destinations are never dialed, `live` can be
 * reserved to trusted callers (everyone else reaches the demo receptionist), and a global daily cap
 * bounds what a day of abuse can cost.
 */
export type OutboundMode = 'off' | 'simulated' | 'demo' | 'live';

export interface OutboundRules {
  readonly mode: OutboundMode;
  readonly habloNumbers: readonly string[];
  readonly demoNumber: string | null;
  readonly allowedPrefixes: readonly string[];
  readonly dailyLimit: number;
  /** `live` only for these callers; the rest get the demo receptionist (or nothing). Absent: anyone. */
  readonly trustedCallers?: readonly string[];
  /** Real dials (`demo` and `live`) per UTC day across all callers. Absent: no global cap. */
  readonly globalDailyLimit?: number;
  /** Live calls to a real place wait for its business hours (ADR 0021). Absent: true. */
  readonly businessHours?: boolean;
}

/** Dials already made today: by this mission's caller, and by everyone. */
export interface DialUsage {
  readonly caller: number;
  readonly all: number;
}

export type DialDecision =
  { readonly ok: true; readonly to: string } | { readonly ok: false; readonly reason: string };

/**
 * A dial to the mission's target. `keepsHours`: it rings at the real place, so it keeps its hours.
 * `simulated`: a call by typing, placed on the simulated phone network whatever the mode (ADR 0025).
 */
export type MissionDialDecision =
  | { readonly ok: true; readonly to: string; readonly keepsHours: boolean; readonly simulated?: true }
  | { readonly ok: false; readonly reason: string };

export function decideDial(mission: Mission, rules: OutboundRules, usage: DialUsage): MissionDialDecision {
  if (mission.status !== 'confirmed' && mission.status !== 'scheduled')
    return { ok: false, reason: `mission is ${mission.status}` };
  if (rules.mode === 'off') return { ok: false, reason: 'outbound calls are disabled' };
  if (isTextClient(mission.requesterPhone))
    return { ok: true, to: mission.targetPhone, keepsHours: false, simulated: true };
  const overGlobalCap = rules.globalDailyLimit !== undefined && usage.all >= rules.globalDailyLimit;
  if ((rules.mode === 'demo' || rules.mode === 'live') && overGlobalCap)
    return { ok: false, reason: 'global daily limit reached' };
  switch (rules.mode) {
    case 'simulated':
      return { ok: true, to: mission.targetPhone, keepsHours: false };
    case 'demo':
      return rules.demoNumber === null
        ? { ok: false, reason: 'no demo receptionist number configured' }
        : { ok: true, to: rules.demoNumber, keepsHours: false };
    case 'live': {
      if (rules.trustedCallers !== undefined && !rules.trustedCallers.includes(mission.requesterPhone))
        return rules.demoNumber === null
          ? { ok: false, reason: 'caller not allowed to place live calls' }
          : { ok: true, to: rules.demoNumber, keepsHours: false };
      const to = mission.targetPhone;
      if (to === mission.requesterPhone) return { ok: false, reason: 'the target is the caller' };
      if (rules.habloNumbers.includes(to)) return { ok: false, reason: 'the target is Hablo itself' };
      if (!rules.allowedPrefixes.some((prefix) => to.startsWith(prefix)))
        return { ok: false, reason: 'country not allowed' };
      if (isHighRiskDestination(to)) return { ok: false, reason: 'high-risk destination' };
      if (usage.caller >= rules.dailyLimit) return { ok: false, reason: 'daily call limit reached' };
      return { ok: true, to, keepsHours: keepsHours(mission, rules) };
    }
  }
}

/**
 * Whether the mission's calls ring at the real place, so they wait for its business hours (ADR 0021):
 * live calls of callers allowed to make them. Demo, simulated and typed calls reach a receptionist that
 * never closes.
 */
export function keepsHours(mission: Mission, rules: OutboundRules): boolean {
  if (rules.mode !== 'live' || rules.businessHours === false) return false;
  if (isTextClient(mission.requesterPhone)) return false;
  return rules.trustedCallers === undefined || rules.trustedCallers.includes(mission.requesterPhone);
}

/** Start of the UTC day of `now`, for the daily limit. */
export function startOfDay(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

/**
 * Calls back to the caller (live consult, ADR 0011; result callback, ADR 0012). The caller asked Hablo
 * for help from this very number, so it may be called in any mode that places calls, as long as it is
 * a real, full number (not anonymous or withheld).
 */
export function decideFollowUp(mission: Mission, rules: OutboundRules): DialDecision {
  if (rules.mode === 'off') return { ok: false, reason: 'outbound calls are disabled' };
  const phone = mission.requesterPhone;
  // A full number, or a browser client Hablo issued (Voice JS SDK / text calls, ADR 0015).
  if (!/^\+[1-9]\d{7,14}$/u.test(phone) && !isHabloClient(phone))
    return { ok: false, reason: 'no callback number' };
  if (rules.habloNumbers.includes(mission.requesterPhone))
    return { ok: false, reason: 'the caller is Hablo itself' };
  // A caller ID can be spoofed: never "call back" a premium or high-risk number (ADR 0017).
  if (isHighRiskDestination(phone)) return { ok: false, reason: 'high-risk destination' };
  return { ok: true, to: mission.requesterPhone };
}
