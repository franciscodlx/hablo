/**
 * The live view's model (ADR 0014): the server streams events per conversation; the page folds them
 * into this state. Pure functions, unit-tested.
 */
export type LanguageCode = 'en-US' | 'es-MX' | 'pt-BR' | 'fr-FR';
export type Leg = 'intake' | 'mission' | 'consult' | 'callback';
export type Speaker = 'caller' | 'hablo' | 'note' | 'keys';

export interface LineEvent {
  readonly type: 'line';
  readonly conversationId: string;
  readonly callSid: string;
  readonly leg: Leg;
  readonly speaker: Speaker;
  readonly text: string;
  readonly at: string;
}

export interface CallEvent {
  readonly type: 'call';
  readonly conversationId: string;
  readonly callSid: string;
  readonly leg: Leg;
  readonly state: 'started' | 'ended';
  readonly at: string;
}

export interface MissionView {
  readonly id: string;
  readonly status: 'draft' | 'confirmed' | 'scheduled' | 'calling' | 'completed' | 'failed' | 'cancelled';
  readonly targetName: string;
  readonly targetPhone: string;
  readonly targetLanguage: LanguageCode;
  readonly requesterLanguage: LanguageCode;
  readonly goal: string;
  readonly outcome: {
    readonly status: 'achieved' | 'partial' | 'not_achieved' | 'needs_caller';
    readonly summary: string;
    readonly callerSummary: string;
    readonly details: readonly string[];
  } | null;
  readonly consults: readonly { readonly question: string; readonly status: string }[];
  readonly failure: string | null;
  readonly notified: boolean;
  /** Tries so far, and when the next one is (ADR 0021). Absent from servers before it. */
  readonly attempts?: number;
  readonly nextAttemptAt?: string | null;
}

export type LiveEvent =
  | LineEvent
  | CallEvent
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
      /** `in`: the caller texted Hablo (ADR 0023). */
      readonly direction?: 'in' | 'out';
      readonly at: string;
    };

/** A text message on the mission: from Hablo, or a reply from the caller (ADR 0023). */
export interface Sms {
  readonly body: string;
  readonly fromCaller: boolean;
}

export interface CallState {
  readonly callSid: string;
  readonly leg: Leg;
  readonly active: boolean;
  readonly startedAt: string;
}

export interface LiveState {
  readonly lines: readonly LineEvent[];
  readonly calls: readonly CallState[];
  readonly mission: MissionView | null;
  readonly sms: readonly Sms[];
}

export const emptyLive: LiveState = { lines: [], calls: [], mission: null, sms: [] };

export function reduceLive(state: LiveState, event: LiveEvent): LiveState {
  switch (event.type) {
    case 'line':
      return { ...state, lines: [...state.lines, event] };
    case 'call': {
      const others = state.calls.filter((call) => call.callSid !== event.callSid);
      const existing = state.calls.find((call) => call.callSid === event.callSid);
      const call: CallState = {
        callSid: event.callSid,
        leg: event.leg,
        active: event.state === 'started',
        startedAt: existing?.startedAt ?? event.at,
      };
      return { ...state, calls: [...others, call].sort((a, b) => a.startedAt.localeCompare(b.startedAt)) };
    }
    case 'mission':
      return { ...state, mission: event.mission };
    case 'sms':
      return { ...state, sms: [...state.sms, { body: event.body, fromCaller: event.direction === 'in' }] };
  }
}

/** Legs where the person on this page is on the line (the others are Hablo with the target). */
export const CALLER_LEGS: readonly Leg[] = ['intake', 'consult', 'callback'];

/** The line the person should talk on now: the newest live one of their legs. */
export function activeCallerLine(state: LiveState): CallState | null {
  const live = state.calls.filter((call) => call.active && CALLER_LEGS.includes(call.leg));
  return live.at(-1) ?? null;
}

/** Lines of the given legs, in order. */
export function linesOf(state: LiveState, legs: readonly Leg[]): readonly LineEvent[] {
  return state.lines.filter((line) => legs.includes(line.leg));
}

/** The language spoken on a leg: the target's on the mission call, the caller's elsewhere. */
export function legLanguage(leg: Leg, mission: MissionView | null, fallback: LanguageCode): LanguageCode {
  if (mission === null) return fallback;
  return leg === 'mission' ? mission.targetLanguage : mission.requesterLanguage;
}

export const LEG_TITLES: Readonly<Record<Leg, string>> = {
  intake: 'Your call with Hablo',
  mission: 'Hablo on the phone',
  consult: 'Hablo is asking you something',
  callback: 'Hablo is calling you back',
};

const STATUS_TEXT: Readonly<Record<MissionView['status'], string>> = {
  draft: 'Drafted — waiting for your yes',
  confirmed: 'Confirmed — Hablo will call when you hang up',
  scheduled: 'Waiting to try again',
  calling: 'Hablo is on the phone',
  completed: 'Done',
  failed: 'Could not complete',
  cancelled: 'Cancelled',
};

export function statusText(mission: MissionView): string {
  if (mission.status === 'completed' && mission.outcome?.status === 'needs_caller') return 'Needs you';
  return STATUS_TEXT[mission.status];
}

/** "Next try: Monday 9:00 AM": when a scheduled mission is dialed again, in the viewer's time (ADR 0021). */
export function nextTryText(mission: MissionView, locale = 'en-US'): string | null {
  if (mission.status !== 'scheduled' || mission.nextAttemptAt == null) return null;
  const when = new Date(mission.nextAttemptAt);
  if (Number.isNaN(when.getTime())) return null;
  return new Intl.DateTimeFormat(locale, { weekday: 'long', hour: 'numeric', minute: '2-digit' }).format(
    when,
  );
}
