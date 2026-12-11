# ADR 0011 — Live consult with the caller, instead of a conference bridge

- Status: accepted
- Date: 2026-12-10

## Context

During a mission call the target often needs something only the caller knows or may decide: a date of
birth, a choice between two slots, a yes to a fee. The roadmap planned to patch the caller into the call
with a conference. But Hablo exists because the caller and the target **do not share a language**: a
conference would put two people who cannot understand each other on one line, and ConversationRelay does
not interpret inside a conference.

## Decision

Hablo keeps the target on hold and **consults the caller on a second line**, then comes back:

1. The mission agent says "one moment, let me check with Ana", calls `ask_caller(question)` and then
   `wait_silently` (a quiet turn: no speech, no "didn't catch that").
2. `ConsultBroker` records the question on the mission (`consults`: one open at a time, at most two per
   call) and the dispatcher places a **consult leg** to the caller's number
   (`/twilio/outbound?mission=…&leg=consult`).
3. The consult session opens with a fixed line ("Hola Ana, soy Hablo. Estoy en la llamada con la clínica
   y necesitan un dato tuyo."), asks the question **in the caller's language**, and calls
   `relay_answer(answer)` with the answer in English.
4. The broker delivers the answer to the live mission session as a **note** (`CallSession.onNote`): a
   bracketed message that the prompt explains is not speech from the person on the phone. Hablo thanks the
   target for waiting and continues.
5. If the consult leg is not answered, reaches a machine, or hangs up without an answer, the note says the
   caller could not be reached: Hablo continues if it may, or reports `needs_caller`.

## Consequences

- Two simultaneous AI call legs coordinated by one orchestrator, each in its own language.
- The mission session stays attached to the broker while live (`attach`/`detach` on open/release).
- A real conference (for callers who share the target's language) remains possible later.
