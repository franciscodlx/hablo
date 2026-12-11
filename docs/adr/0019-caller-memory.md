# ADR 0019 — Remembering returning callers, safely

- Status: accepted
- Date: 2026-12-11

## Context

People call Hablo again for the same places: the clinic, the landlord, the school. Asking them every
time for a name, a number with country code and a language is slow, and hard for exactly the people
Hablo serves. But memory keyed by phone number is dangerous: caller IDs can be spoofed, and a stranger
must never hear someone else's history.

## Decision

- **What is remembered** (`domain/caller-memory.ts`): the caller's name and language, up to five
  contacts (name, number, language) and the last three calls (goal, result, the caller-language
  summary). Learned when a mission ends (`MissionDispatcher.notify`), never from the conversation itself.
- **Only verified caller IDs.** Memory is read and written only when the carrier vouches for the number
  (STIR/SHAKEN full attestation, `StirVerstat=TN-Validation-Passed-A`) or Hablo dialed it itself
  ("call me": whoever answers is at that number). Browser clients are anonymous. A mission records at
  intake whether its caller was verified (`rememberCaller`), so an unverified call never writes into
  someone's memory.
- **Said out loud.** A remembered caller is greeted by name with "I remember your recent calls; if
  you'd rather I forget them, just say so." The `forget_me` tool erases the profile (verified callers
  only, so a spoofer cannot erase someone either) and stops the current call from being remembered.
- **Used as data, not as facts.** The intake prompt lists the memory under its own heading: offer to
  call a known contact again, confirm instead of asking again, never read old numbers or results aloud
  unless asked. Facts for a new call still come from the caller; the explicit-yes guard is unchanged.
- **Stored sealed.** `SqliteCallerMemory` keys rows by an HMAC of the number and seals each profile with
  AES-256-GCM; both keys derive (HKDF) from `LIVE_SECRET`. A copy of the database alone reveals neither
  who called nor whom they called. Rotating the secret forgets everyone.
- **Retention.** 90 days after the last mission; stale profiles are dropped on boot and on recall.
  `MEMORY_ENABLED=false` turns it off.

## Consequences

- "Call the clinic again" becomes one sentence; the demo shows it on the second call.
- Callers outside STIR/SHAKEN (most non-US numbers dialing in) are not remembered unless they use
  "call me". That is the price of never exposing someone's history to a spoofed caller ID.
- Mission records (operational: abuse limits, insights) are separate from memory and are not erased
  by `forget_me`; they hold no transcript.
