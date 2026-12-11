# ADR 0017 — Toll-fraud guards

- Status: accepted
- Date: 2026-12-11

## Context

Hablo places phone calls on someone else's behalf, and the web page lets strangers start them. That is
exactly what toll fraud (IRSF) looks for: make a service call expensive numbers that pay the attacker,
or "call back" a premium number set as a spoofed caller ID. Per-caller limits (ADR 0009) and per-IP
limits (ADR 0015) are not enough against many numbers and many addresses.

## Decision

The rules live in the domain (`domain/phone.ts`, `domain/outbound-policy.ts`) and apply in every path
that dials:

- **High-risk destinations are never dialed or called back**, whatever `OUTBOUND_ALLOWED_PREFIXES` says:
  NANP area codes outside the US and Canada (the Caribbean ranges behind `+1`, the classic one-ring
  scams), `+1 900/976` premium numbers, and premium ranges of Mexico, Spain and the UK. This covers the
  mission target, the consult and result callbacks (a spoofed caller ID), and "call me".
- **Live calls for trusted callers only.** In production, `OUTBOUND_MODE=live` needs
  `LIVE_TRUSTED_CALLERS`. Missions of anyone else, browser clients included, are dialed to the demo
  receptionist, or refused when there is none. The public can try everything; only the owner's phones
  can make Hablo call a real business.
- **Global daily caps.** `OUTBOUND_GLOBAL_DAILY_LIMIT` (50) bounds real mission dials per UTC day across
  all callers, counted from the mission store. `CALL_ME_DAILY_LIMIT` (30) bounds "call me" per 24 hours.
- **The account is the last line.** `pnpm twilio:setup` reports Twilio's Voice dialing permissions for
  the allowed countries and flags high-risk special and toll-fraud ranges that are on.

## Consequences

- A day of abuse costs at most the global caps times `MAX_CALL_SECONDS`, and never reaches premium ranges.
- Some legitimate Caribbean businesses cannot be called; widening that list is a code change with a test.
- Spoofing a trusted caller's number would pass the trust check: the global cap, the country rules and
  Twilio's own fraud controls still apply.
