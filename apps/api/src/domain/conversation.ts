/**
 * The conversation as the model sees it. The key rule (ADR 0004): the history holds what the caller
 * actually HEARD, not what the model generated. When the caller barges in, the assistant message is cut
 * at the point where text-to-speech stopped.
 */

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Readonly<Record<string, unknown>>;
}

export type Message =
  | { readonly role: 'user'; readonly text: string }
  | {
      readonly role: 'assistant';
      readonly text: string;
      readonly toolCalls: readonly ToolCall[];
      readonly interrupted?: boolean;
    }
  | { readonly role: 'tool'; readonly callId: string; readonly name: string; readonly content: string };

/** Marker the model sees on a reply the caller cut off, so it does not assume they heard the rest. */
export const INTERRUPTED_MARKER = '[caller interrupted here]';

/**
 * The part of `spoken` the caller heard, given ConversationRelay's `utteranceUntilInterrupt`.
 * TTS may normalize text (numbers, punctuation), so the match is done on words, ignoring case and
 * punctuation; if the heard text cannot be located, it is trusted as-is.
 */
export function truncateToHeard(spoken: string, heard: string): string {
  const heardWords = words(heard);
  if (heardWords.length === 0) return '';
  const spokenTokens = [...spoken.matchAll(/\S+/gu)];
  let matched = 0;
  for (const token of spokenTokens) {
    const word = normalizeWord(token[0]);
    if (word === '') continue;
    if (word !== heardWords[matched]) return heard.trim();
    matched += 1;
    if (matched === heardWords.length) return spoken.slice(0, token.index + token[0].length);
  }
  return heard.trim();
}

function words(text: string): string[] {
  return text
    .split(/\s+/u)
    .map(normalizeWord)
    .filter((word) => word !== '');
}

function normalizeWord(word: string): string {
  return word.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

/** Ordered, append-only transcript with the one mutation the voice channel needs: cutting a reply. */
export class Transcript {
  private readonly items: Message[] = [];

  get messages(): readonly Message[] {
    return this.items;
  }

  addUser(text: string): void {
    this.items.push({ role: 'user', text });
  }

  addAssistant(text: string, toolCalls: readonly ToolCall[] = []): void {
    this.items.push({ role: 'assistant', text, toolCalls });
  }

  addToolResult(callId: string, name: string, content: string): void {
    this.items.push({ role: 'tool', callId, name, content });
  }

  /**
   * Cuts the last assistant reply to what the caller heard. Tool calls of that reply are kept: their
   * effects already happened. Returns false if there is no assistant reply to cut.
   */
  markLastAssistantInterrupted(heard: string): boolean {
    for (let index = this.items.length - 1; index >= 0; index -= 1) {
      const message = this.items[index];
      if (message?.role !== 'assistant') continue;
      if (message.text === '' && message.toolCalls.length > 0) continue;
      const kept = truncateToHeard(message.text, heard);
      this.items[index] = {
        ...message,
        text: kept === '' ? INTERRUPTED_MARKER : `${kept} ${INTERRUPTED_MARKER}`,
        interrupted: true,
      };
      return true;
    }
    return false;
  }
}
