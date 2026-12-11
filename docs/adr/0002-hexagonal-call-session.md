# ADR 0002 — Hexagonal architecture; the call session is pure orchestration

- Status: accepted
- Date: 2026-12-10

## Context

A voice agent mixes protocol details (ConversationRelay JSON, TwiML, signatures), a streaming model, tools
and business rules. Testing it through real calls costs money and minutes, and is slow.

## Decision

Clean/hexagonal layers, enforced by ESLint (`no-restricted-imports`):

- `domain/` — pure rules: missions, transcript truncation, languages, phone numbers, latency.
- `application/` — use cases and ports: `CallSession`, `CallDesk`, intake tools; ports for the model,
  the call channel, repositories, tickets, clock.
- `infrastructure/` — Muse adapter, offline rule brain, SQLite, tickets.
- `presentation/` — Express webhooks, TwiML, the ConversationRelay WebSocket adapter.
- `main/` — configuration and the composition root.

`CallSession` knows nothing about WebSockets or Twilio: it receives caller events (`onCallerSpeech`,
`onInterrupt`, `onDigit`, `expire`, `close`) and speaks through the `CallChannel` port.

## Consequences

- The hardest behaviors (barge-in, preemption, tool loops, failures) are unit-tested in milliseconds with a
  scripted model and a recording channel.
- Adding the outbound call leg (iteration 2) is a second session with another prompt and tool set.
