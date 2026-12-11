import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

import { type Clock, type IdGenerator, type SessionPurpose, type TicketStore } from '../application/ports.js';

export const systemClock: Clock = {
  now: () => new Date(),
  monotonicMs: () => performance.now(),
};

export const randomIds: IdGenerator = {
  next: (prefix) => `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 20)}`,
};

interface Ticket {
  readonly callSid: string;
  readonly purpose: SessionPurpose;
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

  issue(callSid: string, purpose: SessionPurpose): string {
    this.sweep();
    const ticket = randomBytes(24).toString('base64url');
    this.tickets.set(ticket, { callSid, purpose, expiresAt: this.now() + this.ttlMs });
    return ticket;
  }

  redeem(ticket: string, callSid: string): SessionPurpose | null {
    const entry = this.tickets.get(ticket);
    if (entry === undefined) return null;
    this.tickets.delete(ticket);
    return entry.expiresAt > this.now() && sameText(entry.callSid, callSid) ? entry.purpose : null;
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
