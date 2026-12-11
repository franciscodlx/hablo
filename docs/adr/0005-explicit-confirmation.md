# ADR 0005 — Hablo acts on the caller's behalf only after an explicit, fresh "yes"

- Status: accepted
- Date: 2026-12-10

## Context

Hablo will call real people for the caller. A model that "confirms" on its own (or mishears) would place
calls nobody asked for. Speech recognition errors on numbers are common.

## Decision

- The intake produces a **mission** (`draft` → `confirmed` | `cancelled`) with who to call, the number
  (E.164 only: no guessed country codes), the language spoken there, the goal, what may be shared and what
  must not be agreed to.
- `draft_mission` returns a read-back for the model to say. `confirm_mission` is refused unless the caller
  has spoken **after** the draft was read back (the tool tracks the caller turn of the draft). The model
  cannot confirm in the same turn it drafted.
- Numbers can be typed on the keypad (`dtmfDetection`), which is exact.
- The prompt refuses emergencies (directs to the local emergency number), harassment, deception and
  impersonation, and Hablo always discloses it is an AI when it calls someone.

## Consequences

- Confirmation is enforced in code, not only in the prompt.
