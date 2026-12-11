# ADR 0006 — Twilio requests are signed; relay sessions are bound by single-use tickets

- Status: accepted
- Date: 2026-12-10

## Context

Every call costs money, and a public voice agent is a target for toll fraud and abuse. The webhook and the
relay WebSocket are public URLs.

## Decision

- Voice webhooks require a valid `X-Twilio-Signature` (HMAC-SHA1 of URL + sorted params with the auth
  token), verified in constant time. The implementation is checked against Twilio's documented example.
- The relay handshake also requires `X-Twilio-Signature`. Twilio documents the header but not the exact URL
  form signed for a WebSocket, so both the `wss://` and `https://` forms are accepted (to be pinned with the
  first real call, iteration 5).
- Independently of that, the signed webhook issues a **single-use ticket** bound to the CallSid, passed as
  `<Parameter name="ticket">`. The relay `setup` must carry the ticket for its own CallSid within 60 s,
  or the socket closes with 1008.
- A concurrency cap answers extra calls with a polite `<Say>` + `<Hangup>`; every call has a maximum
  duration that ends with a spoken goodbye.
- `TWILIO_SIGNATURE=off` exists only for local development; production refuses to start with it.

## Consequences

- Forged sockets cannot open sessions even if the WebSocket signature format differs from our assumption.
