import { type Message } from '../../domain/conversation.js';
import { type LanguageModel, type LlmEvent, type LlmRequest } from '../../application/ports.js';
import { serverSentEvents } from './server-sent-events.js';

export type ReasoningEffort = 'minimal' | 'low' | 'medium' | 'high';

export interface MuseSettings {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  /** Voice needs a fast first token: Muse's default effort delays it by seconds. */
  readonly reasoningEffort: ReasoningEffort;
  readonly maxCompletionTokens: number;
}

export class MuseError extends Error {
  constructor(
    readonly status: number,
    readonly detail: string,
  ) {
    super(`Muse responded ${status}: ${detail}`);
    this.name = 'MuseError';
  }
}

interface ChunkToolCall {
  readonly index: number;
  readonly id?: string;
  readonly function?: { readonly name?: string; readonly arguments?: string };
}

interface CompletionChunk {
  readonly choices?: readonly {
    readonly delta?: { readonly content?: string | null; readonly tool_calls?: readonly ChunkToolCall[] };
  }[];
}

/**
 * Meta Muse through its OpenAI-compatible Chat Completions API, streamed (ADR 0003).
 *
 * - Text arrives in `choices[0].delta.content` and is yielded immediately: it goes straight to TTS.
 * - Tool calls arrive in pieces (`delta.tool_calls` by `index`) and are yielded once the stream ends.
 * - `tool_choice` is left at its default (`auto`): Muse rejects other values.
 * - No retries: on a live call a retried answer arrives too late; the session apologizes instead.
 */
export class MuseLanguageModel implements LanguageModel {
  constructor(
    private readonly settings: MuseSettings,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  async *respond(request: LlmRequest, signal: AbortSignal): AsyncIterable<LlmEvent> {
    const response = await this.fetchImpl(`${this.settings.baseUrl.replace(/\/+$/u, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.settings.apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(this.body(request)),
      signal,
    });
    if (!response.ok || response.body === null) {
      throw new MuseError(response.status, (await response.text().catch(() => '')).slice(0, 300));
    }

    const pending = new Map<number, { id: string; name: string; arguments: string }>();
    for await (const data of serverSentEvents(response.body)) {
      if (data === '[DONE]') break;
      const delta = parseChunk(data)?.choices?.[0]?.delta;
      if (delta === undefined) continue;
      if (typeof delta.content === 'string' && delta.content !== '')
        yield { type: 'text', delta: delta.content };
      for (const call of delta.tool_calls ?? []) {
        const entry = pending.get(call.index) ?? { id: '', name: '', arguments: '' };
        entry.id ||= call.id ?? '';
        entry.name += call.function?.name ?? '';
        entry.arguments += call.function?.arguments ?? '';
        pending.set(call.index, entry);
      }
    }
    for (const [index, call] of [...pending.entries()].sort(([a], [b]) => a - b)) {
      yield {
        type: 'tool-call',
        call: { id: call.id || `call-${index}`, name: call.name, arguments: parseArguments(call.arguments) },
      };
    }
  }

  private body(request: LlmRequest): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: this.settings.model,
      stream: true,
      reasoning_effort: this.settings.reasoningEffort,
      max_completion_tokens: this.settings.maxCompletionTokens,
      messages: [{ role: 'system', content: request.system }, ...request.messages.map(toWire)],
    };
    if (request.tools.length > 0) {
      body['tools'] = request.tools.map((tool) => ({
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: tool.inputSchema },
      }));
    }
    return body;
  }
}

function toWire(message: Message): Record<string, unknown> {
  switch (message.role) {
    case 'user':
      return { role: 'user', content: message.text };
    case 'assistant': {
      const wire: Record<string, unknown> = { role: 'assistant', content: message.text };
      if (message.toolCalls.length > 0) {
        wire['tool_calls'] = message.toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: JSON.stringify(call.arguments) },
        }));
      }
      return wire;
    }
    case 'tool':
      return { role: 'tool', tool_call_id: message.callId, content: message.content };
  }
}

function parseChunk(data: string): CompletionChunk | null {
  try {
    return JSON.parse(data) as CompletionChunk;
  } catch {
    return null;
  }
}

function parseArguments(raw: string): Readonly<Record<string, unknown>> {
  if (raw.trim() === '') return {};
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}
