import { type CallerProfile } from '../domain/caller-memory.js';
import { type Message, type ToolCall } from '../domain/conversation.js';
import { type LanguageCode } from '../domain/language.js';
import { type Mission } from '../domain/mission.js';

// --- Language model ------------------------------------------------------------

/** A tool the model may call, described with JSON Schema. */
export interface ToolSpec {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

export interface LlmRequest {
  readonly system: string;
  readonly messages: readonly Message[];
  readonly tools: readonly ToolSpec[];
}

/** Streamed output: text deltas as they arrive, tool calls once complete. */
export type LlmEvent =
  | {
      readonly type: 'text';
      readonly delta: string;
      /** The reply's only text, sent as one piece right before its tool calls: possibly a preamble. */
      readonly beforeTools?: true;
    }
  | { readonly type: 'tool-call'; readonly call: ToolCall };

export interface LanguageModel {
  /** Streams one reply. Must stop promptly (throwing or returning) when `signal` aborts. */
  respond(request: LlmRequest, signal: AbortSignal): AsyncIterable<LlmEvent>;
}

// --- The live call ---------------------------------------------------------------

/** What the session can do on the phone line. The relay adapter turns it into ConversationRelay messages. */
export interface CallChannel {
  /** Streams a piece of the reply to text-to-speech. `last` closes the reply. */
  speak(token: string, options: { readonly last: boolean; readonly language: LanguageCode }): void;
  /** Plays DTMF tones on the line: navigating phone menus (ADR 0013). `0-9`, `*`, `#`, `w` (pause). */
  sendDigits(digits: string): void;
  /** Switches both speech recognition and text-to-speech to another language. */
  switchLanguage(language: LanguageCode): void;
  /** Ends the ConversationRelay session (Twilio then requests the `<Connect action>` URL). */
  end(handoff: Readonly<Record<string, unknown>>): void;
}

// --- Persistence and services -----------------------------------------------------

export interface MissionRepository {
  save(mission: Mission): Promise<void>;
  findById(id: string): Promise<Mission | null>;
  findByCallSid(callSid: string): Promise<Mission | null>;
  recent(limit: number): Promise<readonly Mission[]>;
  /**
   * Real outbound dials made for missions of this caller (`null`: of everyone) since `since` (ADR 0009,
   * 0017). Calls by typing are not counted: they never leave the server (ADR 0025).
   */
  dialsSince(requesterPhone: string | null, since: Date): Promise<number>;
  /** Scheduled missions whose next try is at or before `now`, oldest first (ADR 0021). */
  dueBefore(now: Date): Promise<readonly Mission[]>;
  /** This caller's missions waiting for a later try, soonest first (ADR 0022). */
  pendingFor(requesterPhone: string): Promise<readonly Mission[]>;
}

/**
 * What Hablo remembers about returning callers (ADR 0019), keyed by their phone number. Implementations
 * must not store the number in the clear.
 */
export interface CallerMemory {
  recall(phone: string): Promise<CallerProfile | null>;
  remember(phone: string, profile: CallerProfile): Promise<void>;
  /** Returns whether there was anything to forget. */
  forget(phone: string): Promise<boolean>;
}

/** What a relay session is for: the intake call, an outbound mission call, or the demo receptionist. */
export type SessionPurpose =
  | {
      readonly kind: 'intake';
      readonly callerPhone: string;
      readonly language: LanguageCode;
      /** The caller ID is vouched for: memory may be used (ADR 0019). */
      readonly verified?: boolean;
    }
  | { readonly kind: OutboundLeg; readonly missionId: string }
  | { readonly kind: 'receptionist' };

/**
 * The outbound calls of a mission: to the target (`mission`), to the caller with a question while the
 * target holds (`consult`, ADR 0011), and to the caller with the result (`callback`, ADR 0012).
 */
export type OutboundLeg = 'mission' | 'consult' | 'callback';

/**
 * Single-use tickets that bind a WebSocket session to the signed webhook that created it (ADR 0006):
 * a relay connection is only accepted with the ticket issued for that same call, and the ticket says
 * which kind of session to open.
 */
export interface TicketStore {
  issue(callSid: string, purpose: SessionPurpose): string;
  redeem(ticket: string, callSid: string): SessionPurpose | null;
}

export interface PlaceCallRequest {
  /** `intake`: Hablo calls someone who asked for it ("call me", ADR 0015) to start an intake. */
  readonly leg: OutboundLeg | 'intake';
  readonly to: string;
  readonly from: string;
  /** Voice webhook Twilio requests when the callee answers. */
  readonly answerUrl: string;
  /** Receives the final call status (completed, busy, no-answer, failed, canceled). */
  readonly statusCallbackUrl: string;
  readonly timeoutSeconds: number;
  readonly timeLimitSeconds: number;
  /** Ask Twilio to tell humans from answering machines (`AnsweredBy`). */
  readonly machineDetection: boolean;
  /**
   * With `machineDetection`: on a machine, wait for the end of its greeting (`machine_end_*`) so a message
   * can be left after the beep (result callbacks, ADR 0026).
   */
  readonly leaveMessage?: boolean;
  /** A call by typing (ADR 0025): placed on the simulated phone network whatever the mode. */
  readonly simulated?: true;
}

/** Places outbound phone calls (Twilio REST in production, a simulated network locally). */
export interface OutboundCaller {
  placeCall(request: PlaceCallRequest): Promise<{ readonly callSid: string }>;
}

/** Starts a recording of a call in progress (ADR 0027): demo video only. */
export interface CallRecorder {
  start(callSid: string): Promise<void>;
}

/** Sends text messages (Twilio Messaging in production, the simulated network locally). */
export interface Messenger {
  sendSms(message: { readonly to: string; readonly from: string; readonly body: string }): Promise<void>;
}

export interface Clock {
  now(): Date;
  /** Monotonic milliseconds, for latency. */
  monotonicMs(): number;
}

export interface IdGenerator {
  next(prefix: string): string;
}

export interface Logger {
  info(fields: Readonly<Record<string, unknown>>, message: string): void;
  warn(fields: Readonly<Record<string, unknown>>, message: string): void;
  error(fields: Readonly<Record<string, unknown>>, message: string): void;
}

export const silentLogger: Logger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};
