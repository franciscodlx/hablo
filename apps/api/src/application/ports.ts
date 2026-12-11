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
  { readonly type: 'text'; readonly delta: string } | { readonly type: 'tool-call'; readonly call: ToolCall };

export interface LanguageModel {
  /** Streams one reply. Must stop promptly (throwing or returning) when `signal` aborts. */
  respond(request: LlmRequest, signal: AbortSignal): AsyncIterable<LlmEvent>;
}

// --- The live call ---------------------------------------------------------------

/** What the session can do on the phone line. The relay adapter turns it into ConversationRelay messages. */
export interface CallChannel {
  /** Streams a piece of the reply to text-to-speech. `last` closes the reply. */
  speak(token: string, options: { readonly last: boolean; readonly language: LanguageCode }): void;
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
}

/**
 * Single-use tickets that bind a WebSocket session to the signed webhook that created it (ADR 0006):
 * a relay connection is only accepted with the ticket issued for that same call.
 */
export interface TicketStore {
  issue(callSid: string): string;
  redeem(ticket: string, callSid: string): boolean;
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
