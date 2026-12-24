# ADR 0026 — Fixes from the first real calls

- Status: accepted
- Date: 2026-12-24

## Context

The first calls through the real Twilio numbers, after the account was upgraded, showed three problems the
simulated network could not:

1. **The demo clinic was taken for a voicemail.** Hablo dialed the demo receptionist with
   answering-machine detection on. The receptionist answers at once with a recorded-sounding menu
   ("Thank you for calling Sunrise Family Clinic… press 1…"), so Twilio reported `AnsweredBy=machine_start`.
   Hablo hung up after 3 seconds and scheduled a retry with a "voicemail" SMS. Every demo mission failed
   this way.
2. **A forgotten `end_call` left the caller on an open line.** In one browser call Muse said
   "Gracias, Amado. Adiós." without calling `end_call`. The mission only dials once the intake ends, so
   nothing happened until the caller hung up on their own.
3. **A failing model trapped the caller in apologies.** When Muse hit its monthly spend limit (HTTP 429),
   every turn became "Sorry, I'm having a technical problem… say that again", until the call's time limit.

## Decision

1. **No answering-machine detection toward the demo receptionist.** The dispatcher asks for it only when
   the number dialed is not `DEMO_RECEPTIONIST_NUMBER`. That number is Hablo's own, and never a machine.
   Real targets, and callbacks to the caller, keep detection (ADR 0013, 0021).
2. **A goodbye hangs up.** On the legs with the caller (intake, consult, callback), a reply whose last
   words are a farewell (`saysGoodbye`, in all four languages, never a question) ends the call, as if the
   model had called `end_call`. The legs with the clinic keep relying on the model, which also has to
   report the outcome.
3. **Two model failures in a row end the call.** The first failure is still an apology and an invitation
   to repeat. The second says Hablo is unavailable right now, asks the caller to call again later, and
   hangs up. A turn that works resets the count.

## Consequences

- Demo missions reach Maya. The integration test of a phone caller in `demo` mode checks that no
  detection is requested toward the demo number.
- A caller is never left waiting on an open line after a goodbye. The mission is dialed at once.
- A model outage costs each caller two failed turns, not ten minutes.
- `saysGoodbye` can end a call whose last reply ends with "goodbye" while still expecting an answer. A
  closing question ends with "?" and is never matched.
