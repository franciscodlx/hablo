import { type Mission } from './mission.js';

/**
 * Who Hablo may dial (ADR 0009). Every outbound call costs money and reaches a real person, so the rules
 * are checked in code before any call is placed:
 *
 * - `simulated`: nothing leaves the server; the simulated phone network answers.
 * - `demo`: every mission is dialed to the built-in demo receptionist, whatever the target.
 * - `live`: the real target, only in allowed country codes, never the caller or Hablo itself, and at
 *   most `dailyLimit` dials per caller per day.
 */
export type OutboundMode = 'off' | 'simulated' | 'demo' | 'live';

export interface OutboundRules {
  readonly mode: OutboundMode;
  readonly habloNumbers: readonly string[];
  readonly demoNumber: string | null;
  readonly allowedPrefixes: readonly string[];
  readonly dailyLimit: number;
}

export type DialDecision =
  { readonly ok: true; readonly to: string } | { readonly ok: false; readonly reason: string };

export function decideDial(mission: Mission, rules: OutboundRules, dialsToday: number): DialDecision {
  if (mission.status !== 'confirmed') return { ok: false, reason: `mission is ${mission.status}` };
  switch (rules.mode) {
    case 'off':
      return { ok: false, reason: 'outbound calls are disabled' };
    case 'simulated':
      return { ok: true, to: mission.targetPhone };
    case 'demo':
      return rules.demoNumber === null
        ? { ok: false, reason: 'no demo receptionist number configured' }
        : { ok: true, to: rules.demoNumber };
    case 'live': {
      const to = mission.targetPhone;
      if (to === mission.requesterPhone) return { ok: false, reason: 'the target is the caller' };
      if (rules.habloNumbers.includes(to)) return { ok: false, reason: 'the target is Hablo itself' };
      if (!rules.allowedPrefixes.some((prefix) => to.startsWith(prefix)))
        return { ok: false, reason: 'country not allowed' };
      if (dialsToday >= rules.dailyLimit) return { ok: false, reason: 'daily call limit reached' };
      return { ok: true, to };
    }
  }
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
  if (!/^\+[1-9]\d{7,14}$/u.test(phone) && !/^client:hablo-web-[a-f0-9]{12}$/u.test(phone))
    return { ok: false, reason: 'no callback number' };
  if (rules.habloNumbers.includes(mission.requesterPhone))
    return { ok: false, reason: 'the caller is Hablo itself' };
  return { ok: true, to: mission.requesterPhone };
}
