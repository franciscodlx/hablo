import { type LanguageCode } from '../domain/language.js';
import { type Mission, type MissionStatus, type OutcomeStatus } from '../domain/mission.js';
import { maskPhone } from '../domain/phone.js';

/**
 * The live view of a conversation (ADR 0014): everything that happens on every leg of one request, as it
 * happens. A conversation is identified by the CallSid of the intake call; all mission legs belong to it.
 */
export type LiveLeg = 'intake' | 'mission' | 'consult' | 'callback';

export type LiveSpeaker = 'caller' | 'hablo' | 'note' | 'keys';

/** What the live view may show about a mission: no raw phone numbers, no consult answers. */
export interface MissionView {
  readonly id: string;
  readonly status: MissionStatus;
  readonly targetName: string;
  readonly targetPhone: string;
  readonly targetLanguage: LanguageCode;
  readonly requesterLanguage: LanguageCode;
  readonly goal: string;
  readonly outcome: {
    readonly status: OutcomeStatus;
    readonly summary: string;
    readonly callerSummary: string;
    readonly details: readonly string[];
  } | null;
  readonly consults: readonly { readonly question: string; readonly status: string }[];
  readonly failure: string | null;
  readonly notified: boolean;
  /** Tries so far, and when the next one is (ADR 0021). */
  readonly attempts: number;
  readonly nextAttemptAt: string | null;
}

export type LiveEvent =
  | {
      readonly type: 'line';
      readonly conversationId: string;
      readonly callSid: string;
      readonly leg: LiveLeg;
      readonly speaker: LiveSpeaker;
      readonly text: string;
      readonly at: string;
    }
  | {
      readonly type: 'call';
      readonly conversationId: string;
      readonly callSid: string;
      readonly leg: LiveLeg;
      readonly state: 'started' | 'ended';
      readonly at: string;
    }
  | {
      readonly type: 'mission';
      readonly conversationId: string;
      readonly mission: MissionView;
      readonly at: string;
    }
  | {
      readonly type: 'sms';
      readonly conversationId: string;
      readonly body: string;
      /** `in`: the caller texted Hablo (ADR 0023). Absent: Hablo texted the caller. */
      readonly direction?: 'in' | 'out';
      readonly at: string;
    };

/** Where live events go. Publishing never fails the call: a broken view must not break a phone call. */
export interface LiveFeed {
  publish(event: LiveEvent): void;
}

export const silentFeed: LiveFeed = { publish: () => undefined };

export function missionView(mission: Mission): MissionView {
  return {
    id: mission.id,
    status: mission.status,
    targetName: mission.targetName,
    targetPhone: maskPhone(mission.targetPhone),
    targetLanguage: mission.targetLanguage,
    requesterLanguage: mission.requesterLanguage,
    goal: mission.goal,
    outcome: mission.outcome,
    consults: mission.consults.map((consult) => ({ question: consult.question, status: consult.status })),
    failure: mission.failure,
    notified: mission.notifiedAt !== null,
    attempts: mission.attempts,
    nextAttemptAt: mission.nextAttemptAt ?? null,
  };
}

/** Reading side of the live feed: history for late watchers, then every new event. */
export interface LiveFeedReader {
  history(conversationId: string): readonly LiveEvent[];
  subscribe(conversationId: string, listener: (event: LiveEvent) => void): () => void;
  /** The most recently active conversation (presenter mode). */
  latest(): string | null;
}

/**
 * Who may watch a conversation (ADR 0014): whoever started it gets a key bound to it. Transcripts are
 * personal data, so there is no listing and no guessable URL.
 */
export interface LiveAccess {
  keyFor(conversationId: string): string;
  canWatch(conversationId: string, key: string): boolean;
}
