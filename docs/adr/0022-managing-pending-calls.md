# ADR 0022 — Managing pending calls: cancel, move, or choose the time

- Status: accepted
- Date: 2026-12-11

## Context

Since ADR 0021 a call can wait for days: the clinic was busy, or closed, so Hablo tries again later.
Plans change in the meantime. The caller may solve it some other way, or learn that the office opens
at 7, earlier than Hablo's default hours. Until now the only answer was to wait for Hablo to give up.
People also often know the right moment when they ask ("call them tomorrow at 10, they're busy in the
mornings"). That is the caller's call to make, not a default's.

Changing a call is also an attack surface. A caller ID can be spoofed, and a stranger must not be able
to cancel or move someone else's call.

## Decision

- **Who may manage pending calls** (`canManagePending`):
  - A caller ID the carrier verified (STIR/SHAKEN A) or that Hablo itself dialed ("call me"). This is
    the same rule as memory (ADR 0019).
  - A browser client Hablo issued (`client:hablo-web-…`). Hablo authenticates those itself, so they
    cannot be spoofed.
  - Everyone else gets the usual greeting and no pending-call tools.
- **Hablo brings it up first.** When such a caller has a call waiting, the greeting says so: "Sigue
  pendiente tu llamada a la clínica Sunrise: la intento el viernes, 9:00 a.m. GMT-6. ¿La cambio o la
  cancelo, o llamo a alguien más?". A returning caller is still told that Hablo remembers them.
- **The intake prompt lists the pending calls** (mission id, who, next try in the caller's words, why it
  waits, and the local time where it rings). Two tools act on them:
  - `cancel_pending(missionId)`: `scheduled → cancelled`.
  - `reschedule_pending(missionId, localTime)`: the next try moves to the time asked for.
  - Both check that the mission belongs to this caller and is still waiting.
  - They need no read-back: the call was already confirmed with a yes (ADR 0005), and nothing new is
    dialed. Hablo says what it did.
- **Choosing the time when asking.** `draft_mission` takes an optional `callAtLocal`. The draft result
  always gives the local time there now, so the model can turn "tomorrow at 10" into a date. After the
  yes, Hablo says when it will call and the mission waits as `scheduled` with the reason `requested`.
- **Times are wall-clock times where the call rings** (`domain/chosen-time.ts`):
  - They are converted with the place's time zone, then the caller's, then UTC. DST is handled.
  - A caller-chosen time (`chosenAt`) may fall outside the default hours of ADR 0021: the caller knows
    the place.
  - Never at night (07:00–20:00 there), never in the past, at most 7 days ahead.
  - Once that try is dialed, `chosenAt` is cleared and later retries follow the normal rules.
  - A time the caller just chose sends no SMS: they know.
- **On the web**, a text call's identity is per call, so the conversation page of a waiting mission offers
  **Call Hablo about this call**:
  - It starts a new text call as the same client. `POST /api/text-calls` takes `continueFrom` with the
    conversation id and its live key; a wrong key gets 403.
  - Hablo then greets with the pending call, exactly like a verified phone caller.

## Consequences

- A waiting call is no longer a black box: the caller can cancel it or move it in one sentence, by phone
  or from the page.
- The intake can express "when", which phone calls in real life often hinge on, without a calendar UI.
- A caller whose number is not verified cannot manage pending calls by phone. That is the price of not
  letting spoofed caller IDs touch someone else's calls. Verified numbers and "call me" cover most cases.
- The model converts relative times ("tomorrow at 10") using the local clock it is given. A wrong
  conversion shows up when Hablo reads the time back, and the bounds keep it from calling at night or
  months later.
