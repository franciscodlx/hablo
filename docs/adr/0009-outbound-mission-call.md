# ADR 0009 — The outbound mission call

- Status: accepted
- Date: 2026-12-10

## Context

After the caller confirms a mission, Hablo must call the target, in the target's language, pursue the goal
within the limits it was given, and record what happened. The call reaches a real person (or a machine),
costs money, and must never mislead anyone about who is calling.

## Decision

- **When:** the mission is dialed when the intake call ends (`CallDesk.release` → `MissionDispatcher`),
  so the caller's line is free for the callback (iteration 3).
- **How:** Twilio REST `Calls.json` with `Url` = our signed voice webhook
  `/twilio/outbound?mission=<id>`, `StatusCallback` = `/twilio/outbound/status?mission=<id>`,
  `MachineDetection=Enable`, a ring timeout and `TimeLimit`. The answer webhook issues a single-use ticket
  with purpose `mission` (ADR 0006), so the relay session opens with the mission's brief and tools.
- **Who speaks first:** no `welcomeGreeting` on outbound calls. Hablo waits for the callee's first words
  ("Sunrise Clinic, how can I help?"), then the session itself says the **opening line, built in code**:
  "Hello, this is Hablo, an AI assistant calling on behalf of Ana Ruiz." The model continues the same
  reply with the goal. The AI disclosure never depends on the prompt.
- **Brief:** the mission prompt contains the goal, what may be shared, what must not be agreed to, and
  the rule to report `needs_caller` when a decision belongs to the caller.
- **Outcome:** the agent calls `report_outcome` (`achieved | partial | not_achieved | needs_caller`,
  summary, concrete details) before saying goodbye; it may correct it until the call ends.
- **Failures:** `AnsweredBy=machine*|fax` → hang up, `failed: voicemail`. Status callback `busy`,
  `no-answer`, `failed`, `canceled`, or `completed` without an outcome → `failed`.
- **Policy, in code (`decideDial`):**
  - `OUTBOUND_MODE=simulated` — nothing leaves the server (ADR 0008).
  - `demo` — every mission is dialed to the demo receptionist (ADR 0010), whatever the target.
  - `live` — the real target, only in `OUTBOUND_ALLOWED_PREFIXES`, never the caller or Hablo's own
    numbers, at most `OUTBOUND_DAILY_LIMIT` dials per caller per UTC day.
  - `off` — missions are recorded, not dialed. Production refuses `simulated`.

## Consequences

- Mission lifecycle: `draft → confirmed → calling → completed | failed` (or `cancelled` before dialing).
- Retries and voicemail messages are left for later iterations.
