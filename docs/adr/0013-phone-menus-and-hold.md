# ADR 0013 — Phone menus, hold and quiet turns

- Status: accepted
- Date: 2026-12-10

## Context

Real businesses answer with recorded menus ("for appointments, press 1"), put callers on hold with music,
and play announcements. An agent that talks to a recording, or answers hold music with "sorry, I didn't
catch that", fails the call.

## Decision

- `press_keys(digits)` → ConversationRelay `sendDigits` (0-9, `*`, `#`, `w` = pause). It is a **quiet**
  effect: the turn produces no speech.
- `wait_silently()` → a quiet turn while on hold, hearing a recording, or waiting for a consult answer.
- A quiet turn closes with an empty `last: true` reply (the line knows Hablo is done for now) and never
  triggers the "didn't catch that" fallback.
- The outbound **opening line is lazy**: it is spoken right before the first words of the first spoken
  reply, so Hablo does not introduce itself to a menu; the person who picks up hears the disclosure first.
  The mission prompt tells the model the opening is already said.
- The demo receptionist sits behind a phone menu (`digitMode: 'single'`: each key is handed over at
  once). The simulated network forwards Hablo's tones to it and waits while Hablo is quiet.

## Consequences

- The demo shows the agent navigating a menu, holding, consulting and coming back, end to end.
