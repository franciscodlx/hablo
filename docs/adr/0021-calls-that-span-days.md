# ADR 0021 — Calls that span days: retries at business hours

- Status: accepted
- Date: 2026-12-11

## Context

Real phone calls often fail the first time. The clinic's line is busy at 9:05, the landlord does not pick
up, or the caller asks at 11 PM and the office is closed. Until now Hablo gave up after one try and told
the caller "call me again to retry". That pushes the chore back onto the person Hablo exists to help, often
someone who struggles with these calls. People keep trying, so Hablo should too. It must also stay a
polite caller: no hammering a business, and no ringing anyone at night.

## Decision

- **A new mission status, `scheduled`.** It applies when a try reaches nobody: `no-answer`, `busy`,
  `voicemail`, or Hablo at capacity (`hablo-busy`). If tries are left, the mission is `scheduled` with a
  `nextAttemptAt`, and the reason is kept in `failure`. When it is due it is dialed again
  (`scheduled → calling`), and every try passes the outbound policy again, including the daily limits.
  Anything else still ends the mission: a person answered without an outcome, a blocked dial, or a
  carrier failure.
- **Bounded** (`domain/retry-policy.ts`, `RETRY_*` settings):
  - At most `RETRY_MAX_ATTEMPTS` tries (3).
  - The next try comes `RETRY_AFTER_SECONDS` after no answer or voicemail (30 min), or
    `RETRY_BUSY_SECONDS` after a busy line (10 min).
  - No try is scheduled later than `RETRY_HORIZON_HOURS` after the caller's "yes" (72 h).
  - In `simulated` mode nothing real rings, so the defaults are seconds and the showcase can show it.
  - Production `live` refuses to boot with waits under 10 min (no answer) and 5 min (busy).
- **Business hours** (`domain/business-hours.ts`):
  - Hours are weekdays 9:00–16:45 local, the last time a call may start. The time zone comes from the
    number: the country code, the area code for the largest North American and Mexican cities, and all
    four US zones for an unknown US area code (open only when all are open, 12:00–16:45 Eastern).
  - Countries not in the table have no known hours. Hablo does not invent them and calls right away.
  - Hours apply only when the call rings at the real place: `live` mode for a caller allowed to make live
    calls (`keepsHours`). Demo and simulated calls reach a receptionist that never closes.
    `OUTBOUND_BUSINESS_HOURS=false` turns hours off.
- **Closed at the "yes"**:
  - If the place is closed when the caller confirms, `confirm_mission` says when it opens. Hablo tells
    the caller in their language ("they're closed now; I'll call when they open, Friday 11:00 AM GMT-6").
  - The mission is then `scheduled` with the reason `closed`. Waiting for opening hours does not count as
    a try.
  - If the place opens only beyond the horizon, the mission fails as `closed` and the caller is told.
- **The caller is kept informed, without being called at night**:
  - Each scheduled try sends an SMS that says why and when Hablo tries again, in the caller's language
    and time zone, with the zone named ("el viernes, 11:00 a.m. GMT-6").
  - The callback comes only once, when the mission is over, as before (ADR 0012). The final SMS says how
    many tries were made.
  - Browser callers have no phone to text: their live view shows "Waiting to try again", the reason and
    the next try.
- **The scheduler** (`MissionDispatcher.dialDue`, started by the container every `RETRY_POLL_SECONDS`)
  reads due missions from SQLite (`dueBefore`, indexed on `status`):
  - Scheduled tries survive restarts and deploys.
  - Sweeps never overlap, and a draining process stops sweeping so the next one takes over (ADR 0016).
- **Late statuses are ignored.** A status callback whose `CallSid` is not the mission's current call
  (an earlier try) changes nothing.
- **Visible**:
  - The mission card shows the next try and the number of tries.
  - Insights count missions that needed more than one try and how many got through in the end.
  - In the simulated network the demo clinic has a **busy line**, `+1 415 555 0199`: the first try of each
    mission finds it busy and the next one gets through. The E2E suite and the showcase use it.
- **Evals** (ADR 0020) still judge one call (`RETRY_MAX_ATTEMPTS=1` in the harness). Retries have their
  own unit, integration and E2E tests.

## Consequences

- A busy line or an unanswered call no longer means "call me again": most missions that failed on the
  first try now get done without the caller lifting a finger.
- The daily limits count every try, so retries spend the same budget as first calls.
  - The count is conservative: a mission dialed today counts all of its tries.
  - Toll-fraud guards (ADR 0017) apply to each try unchanged.
- Time zones from numbers are a guess. Mobile numbers travel with their owners, and a business may keep
  other hours.
  - The window is deliberately narrow (weekdays, 9:00 to 16:45).
  - Countries Hablo does not know get no window rather than a wrong one.
  - A caller-stated window ("they open at 7") is a possible next step.
- A caller cannot yet cancel a scheduled try by calling back. The try is bounded by the horizon, and the
  domain already allows `scheduled → cancelled`.
