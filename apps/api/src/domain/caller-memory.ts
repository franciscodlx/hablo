import { type LanguageCode } from './language.js';
import { type Mission } from './mission.js';
import { isE164, isHabloClient } from './phone.js';

/**
 * What Hablo remembers about a returning caller (ADR 0019): enough to save them time, nothing more.
 * Their name and language, the last places they asked Hablo to call, and how the last calls went.
 * Kept per phone number for `MEMORY_DAYS` after the last mission, and forgotten on request.
 */
export interface CallerProfile {
  readonly name: string | null;
  readonly language: LanguageCode;
  /** Most recent first, one per number. */
  readonly contacts: readonly KnownContact[];
  /** Most recent first. */
  readonly history: readonly PastCall[];
  readonly updatedAt: string;
}

export interface KnownContact {
  readonly name: string;
  readonly phone: string;
  readonly language: LanguageCode;
}

export interface PastCall {
  readonly targetName: string;
  readonly goal: string;
  /** `achieved`, `partial`, `not_achieved`, `needs_caller`, or the failure (`no-answer`, `busy`…). */
  readonly result: string;
  /** In the caller's language when Hablo had one, else in English. */
  readonly summary: string;
  readonly at: string;
}

export const MEMORY_DAYS = 90;
const MAX_CONTACTS = 5;
const MAX_HISTORY = 3;

/**
 * Whether memory may be used on this call. A caller ID can be spoofed, so Hablo only recalls when the
 * carrier vouches for it (STIR/SHAKEN full attestation, `StirVerstat=TN-Validation-Passed-A`) or when
 * Hablo itself dialed the number ("call me": whoever answers is at that number). Browser clients are
 * anonymous and never remembered.
 */
export function callerIsVerified(call: {
  readonly callerPhone: string;
  readonly stirVerstat?: string | undefined;
  readonly placedByHablo: boolean;
}): boolean {
  if (!isE164(call.callerPhone)) return false;
  return call.placedByHablo || call.stirVerstat === 'TN-Validation-Passed-A';
}

/**
 * Who may cancel or move their pending calls (ADR 0022): a verified number, or a browser client Hablo
 * itself issued (`client:hablo-web-…` or `client:hablo-text-…`, authenticated by Hablo, so it cannot be
 * spoofed).
 */
export function canManagePending(callerPhone: string, verified: boolean): boolean {
  return verified || isHabloClient(callerPhone);
}

/** Adds a finished mission to the caller's profile (pure). Only finished missions teach anything. */
export function rememberMission(profile: CallerProfile | null, mission: Mission, now: Date): CallerProfile {
  if (mission.status !== 'completed' && mission.status !== 'failed') return profile ?? emptyFor(mission, now);
  const contact: KnownContact = {
    name: mission.targetName,
    phone: mission.targetPhone,
    language: mission.targetLanguage,
  };
  const call: PastCall = {
    targetName: mission.targetName,
    goal: mission.goal,
    result: mission.outcome?.status ?? mission.failure ?? 'unknown',
    summary: mission.outcome?.callerSummary ?? mission.outcome?.summary ?? '',
    at: (mission.finishedAt ?? now.toISOString()).slice(0, 10),
  };
  const previous = profile ?? emptyFor(mission, now);
  return {
    name: mission.requesterName?.trim() === '' ? previous.name : (mission.requesterName ?? previous.name),
    language: mission.requesterLanguage,
    contacts: [contact, ...previous.contacts.filter((known) => known.phone !== contact.phone)].slice(
      0,
      MAX_CONTACTS,
    ),
    history: [call, ...previous.history].slice(0, MAX_HISTORY),
    updatedAt: now.toISOString(),
  };
}

/** Profiles untouched for `MEMORY_DAYS` are forgotten. */
export function isStale(profile: CallerProfile, now: Date, days = MEMORY_DAYS): boolean {
  return now.getTime() - new Date(profile.updatedAt).getTime() > days * 24 * 60 * 60 * 1000;
}

function emptyFor(mission: Mission, now: Date): CallerProfile {
  return {
    name: null,
    language: mission.requesterLanguage,
    contacts: [],
    history: [],
    updatedAt: now.toISOString(),
  };
}
