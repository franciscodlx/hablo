import { type ToolCall } from '../../src/domain/conversation.js';
import { type LanguageCode } from '../../src/domain/language.js';
import { type Mission } from '../../src/domain/mission.js';
import {
  type CallChannel,
  type Clock,
  type IdGenerator,
  type LanguageModel,
  type LlmEvent,
  type LlmRequest,
  type MissionRepository,
  type TicketStore,
} from '../../src/application/ports.js';

export const text = (delta: string): LlmEvent => ({ type: 'text', delta });
export const tool = (name: string, args: Record<string, unknown> = {}, id = `call-${name}`): LlmEvent => ({
  type: 'tool-call',
  call: { id, name, arguments: args } satisfies ToolCall,
});

/**
 * A model that plays back one scripted reply per call. A reply may contain `'wait'`: the stream then
 * blocks until `release()` or until it is aborted (to test barge-in mid-reply).
 */
export class ScriptedModel implements LanguageModel {
  readonly requests: LlmRequest[] = [];
  private releaseWait: (() => void) | null = null;

  constructor(private readonly replies: (readonly (LlmEvent | 'wait' | 'fail')[])[]) {}

  async *respond(request: LlmRequest, signal: AbortSignal): AsyncIterable<LlmEvent> {
    this.requests.push({ ...request, messages: [...request.messages] });
    const reply = this.replies.shift() ?? [text('(no more script)')];
    for (const step of reply) {
      if (signal.aborted) return;
      if (step === 'fail') throw new Error('model exploded');
      if (step === 'wait') {
        await new Promise<void>((resolve) => {
          this.releaseWait = resolve;
          signal.addEventListener('abort', () => {
            resolve();
          });
        });
        if (aborted(signal)) throw new DOMException('aborted', 'AbortError');
        continue;
      }
      await Promise.resolve();
      yield step;
    }
  }

  release(): void {
    this.releaseWait?.();
  }
}

export interface Spoken {
  readonly token: string;
  readonly last: boolean;
  readonly language: LanguageCode;
}

export class RecordingChannel implements CallChannel {
  readonly spoken: Spoken[] = [];
  readonly languages: LanguageCode[] = [];
  readonly ends: Readonly<Record<string, unknown>>[] = [];

  speak(token: string, options: { readonly last: boolean; readonly language: LanguageCode }): void {
    this.spoken.push({ token, ...options });
  }

  switchLanguage(language: LanguageCode): void {
    this.languages.push(language);
  }

  end(handoff: Readonly<Record<string, unknown>>): void {
    this.ends.push(handoff);
  }

  /** Complete replies, as the caller would hear them. */
  get replies(): string[] {
    const replies: string[] = [];
    let current = '';
    for (const piece of this.spoken) {
      current += piece.token;
      if (piece.last) {
        replies.push(current);
        current = '';
      }
    }
    return replies;
  }
}

export class FixedClock implements Clock {
  private ms = 0;
  constructor(private readonly date = new Date('2026-12-10T18:00:00Z')) {}
  now(): Date {
    return this.date;
  }
  monotonicMs(): number {
    this.ms += 10;
    return this.ms;
  }
}

export class SequentialIds implements IdGenerator {
  private count = 0;
  next(prefix: string): string {
    this.count += 1;
    return `${prefix}_${this.count}`;
  }
}

export class MemoryMissions implements MissionRepository {
  readonly items = new Map<string, Mission>();
  save(mission: Mission): Promise<void> {
    this.items.set(mission.id, mission);
    return Promise.resolve();
  }
  findById(id: string): Promise<Mission | null> {
    return Promise.resolve(this.items.get(id) ?? null);
  }
  findByCallSid(callSid: string): Promise<Mission | null> {
    const found = [...this.items.values()].filter((mission) => mission.callSid === callSid).at(-1);
    return Promise.resolve(found ?? null);
  }
  recent(limit: number): Promise<readonly Mission[]> {
    return Promise.resolve([...this.items.values()].reverse().slice(0, limit));
  }
}

export class AcceptAllTickets implements TicketStore {
  issue(callSid: string): string {
    return `ticket-${callSid}`;
  }
  redeem(ticket: string, callSid: string): boolean {
    return ticket === `ticket-${callSid}`;
  }
}

/** Reads the signal without TypeScript's narrowing: it flips during awaits. */
const aborted = (signal: AbortSignal): boolean => signal.aborted;

export const instant = (): Promise<void> => Promise.resolve();
