import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

import { type Clock, type IdGenerator, type TicketStore } from '../application/ports.js';

export const systemClock: Clock = {
  now: () => new Date(),
  monotonicMs: () => performance.now(),
};

export const randomIds: IdGenerator = {
  next: (prefix) => `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 20)}`,
};

interface Ticket {
  readonly callSid: string;
  readonly expiresAt: number;
}

/**
 * Single-use relay tickets kept in memory (ADR 0006). They only live for the seconds between the
 * signed voice webhook and the relay handshake, so a restart simply makes the in-flight call retry.
 */
export class MemoryTicketStore implements TicketStore {
  private readonly tickets = new Map<string, Ticket>();

  constructor(
    private readonly ttlMs = 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  issue(callSid: string): string {
    this.sweep();
    const ticket = randomBytes(24).toString('base64url');
    this.tickets.set(ticket, { callSid, expiresAt: this.now() + this.ttlMs });
    return ticket;
  }

  redeem(ticket: string, callSid: string): boolean {
    const entry = this.tickets.get(ticket);
    if (entry === undefined) return false;
    this.tickets.delete(ticket);
    return entry.expiresAt > this.now() && sameText(entry.callSid, callSid);
  }

  private sweep(): void {
    const now = this.now();
    for (const [ticket, entry] of this.tickets) if (entry.expiresAt <= now) this.tickets.delete(ticket);
  }
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
