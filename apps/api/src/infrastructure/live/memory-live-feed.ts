import { createHmac, timingSafeEqual } from 'node:crypto';

import {
  type LiveAccess,
  type LiveEvent,
  type LiveFeed,
  type LiveFeedReader,
} from '../../application/live.js';

interface Conversation {
  readonly events: LiveEvent[];
  readonly listeners: Set<(event: LiveEvent) => void>;
  touchedAt: number;
}

/**
 * The live feed in memory (ADR 0014): a bounded history per conversation for late watchers, and
 * fan-out to current watchers. Old and excess conversations are forgotten: this is a view, not a record
 * (missions live in SQLite).
 */
export class MemoryLiveFeed implements LiveFeed, LiveFeedReader {
  private readonly conversations = new Map<string, Conversation>();

  constructor(
    private readonly options: {
      readonly maxEvents?: number;
      readonly maxConversations?: number;
      readonly ttlMs?: number;
      readonly now?: () => number;
    } = {},
  ) {}

  publish(event: LiveEvent): void {
    const conversation = this.conversation(event.conversationId);
    conversation.events.push(event);
    const maxEvents = this.options.maxEvents ?? 500;
    if (conversation.events.length > maxEvents)
      conversation.events.splice(0, conversation.events.length - maxEvents);
    for (const listener of conversation.listeners) {
      try {
        listener(event);
      } catch {
        // A broken watcher never breaks the call.
      }
    }
  }

  history(conversationId: string): readonly LiveEvent[] {
    return this.conversations.get(conversationId)?.events ?? [];
  }

  subscribe(conversationId: string, listener: (event: LiveEvent) => void): () => void {
    const conversation = this.conversation(conversationId);
    conversation.listeners.add(listener);
    return () => {
      conversation.listeners.delete(listener);
    };
  }

  latest(): string | null {
    let latest: string | null = null;
    let at = -1;
    for (const [id, conversation] of this.conversations) {
      if (conversation.events.length > 0 && conversation.touchedAt >= at) {
        latest = id;
        at = conversation.touchedAt;
      }
    }
    return latest;
  }

  private conversation(id: string): Conversation {
    const now = this.now();
    let conversation = this.conversations.get(id);
    if (conversation === undefined) {
      conversation = { events: [], listeners: new Set(), touchedAt: now };
      this.conversations.set(id, conversation);
    }
    conversation.touchedAt = now;
    this.prune(now, id);
    return conversation;
  }

  /** Forgets expired and excess conversations, never the one in use (`keep`). */
  private prune(now: number, keep: string): void {
    const ttl = this.options.ttlMs ?? 2 * 60 * 60 * 1000;
    for (const [id, conversation] of this.conversations) {
      if (id !== keep && conversation.listeners.size === 0 && now - conversation.touchedAt > ttl)
        this.conversations.delete(id);
    }
    const max = this.options.maxConversations ?? 200;
    while (this.conversations.size > max) {
      const oldest = [...this.conversations.entries()]
        .filter(([id]) => id !== keep)
        .sort(([, a], [, b]) => a.touchedAt - b.touchedAt)[0];
      if (oldest === undefined) break;
      this.conversations.delete(oldest[0]);
    }
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}

/** Watch keys: HMAC-SHA256 of the conversation id with a server secret. */
export class HmacLiveAccess implements LiveAccess {
  constructor(private readonly secret: string) {}

  keyFor(conversationId: string): string {
    return createHmac('sha256', this.secret).update(conversationId).digest('base64url').slice(0, 32);
  }

  canWatch(conversationId: string, key: string): boolean {
    const expected = Buffer.from(this.keyFor(conversationId));
    const given = Buffer.from(key);
    return expected.length === given.length && timingSafeEqual(expected, given);
  }
}
