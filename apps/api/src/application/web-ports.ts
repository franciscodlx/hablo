import { type LanguageCode } from '../domain/language.js';

/**
 * Browser-facing capabilities (ADR 0015). Each is optional: the web page shows only what the server
 * can actually do in its configuration.
 */

/** A phone call in text from the browser, through the simulated phone network. */
export interface TextCalls {
  /**
   * Dials Hablo as a web client. The intake CallSid is the conversation id. With `continueFrom` (a
   * conversation this client started, already authorized by its key), it dials as that same client, so
   * Hablo sees the same caller and its pending calls (ADR 0022).
   */
  start(
    language: LanguageCode,
    continueFrom?: string,
  ): Promise<{ readonly clientId: string; readonly callSid: string }>;
  /** The web client says something on one of its lines (intake, consult, callback). */
  say(clientId: string, callSid: string, text: string): boolean;
  press(clientId: string, callSid: string, digits: string): boolean;
  hangUp(clientId: string, callSid: string): boolean;
}

/** Twilio Voice JS SDK access tokens: real voice calls from the browser. */
export interface VoiceTokens {
  issue(identity: string): { readonly token: string; readonly expiresInSeconds: number };
}

/** Web client identities Hablo issues, as Twilio `client:` addresses (callable for consults/callbacks). */
export const WEB_CLIENT_PATTERN = /^client:hablo-web-[a-f0-9]{12}$/u;

export function webClientAddress(id: string): string {
  return `client:${id}`;
}

export type CallMeResult =
  | { readonly ok: true; readonly callSid: string }
  | {
      readonly ok: false;
      readonly reason: 'disabled' | 'bad-code' | 'bad-number' | 'not-allowed' | 'too-many' | 'failed';
    };

export interface CallMeRequest {
  readonly phone: string;
  readonly language: LanguageCode;
  readonly code: string;
  readonly ip: string;
}
