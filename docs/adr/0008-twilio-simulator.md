# ADR 0008 — A Twilio simulator for calls in text

- Status: accepted
- Date: 2026-12-10

## Context

Twilio's guidance: develop locally, test logic in text before calling, keep calls short. Real calls need an
upgraded account, a number and credit, and are slow to iterate on.

## Decision

`scripts/lib/twilio-simulator.ts` plays Twilio's part exactly: it posts the signed voice webhook, reads the
TwiML (relay URL, greeting, ticket), opens the relay socket with a signed handshake and sends `setup`,
`prompt`, `interrupt` and `dtmf` messages; it collects `text`, `language` and `end` messages.

It powers `pnpm call` (talk by typing), `pnpm demo` (a scripted Spanish call) and the integration tests,
all through the real server (same container, same routes).

## Consequences

- Real phone calls are reserved for voice quality and latency checks (iteration 5).
