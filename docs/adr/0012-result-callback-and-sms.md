# ADR 0012 — The caller gets the result: SMS summary and a callback in their language

- Status: accepted
- Date: 2026-12-10

## Context

A mission ends after the caller hung up. They need the result, in their language, without having to call
back or read English.

## Decision

- When a mission is over (`completed` or `failed`), `MissionDispatcher.notify` runs **once**
  (`notifiedAt`): from the release of the mission session, the mission leg's final status callback, or a
  blocked dial.
- **SMS** (`Messenger`): a short text in the caller's language, built in code (`smsSummary`): the
  outcome's `callerSummary` (written by the agent in the caller's language through `report_outcome`)
  plus up to three details, or why the call failed. `SMS_ENABLED=false` turns it off. A failed SMS never
  blocks the callback. (US long codes need A2P 10DLC registration to text US recipients.)
- **Callback leg** (`leg=callback`): opens with a fixed line ("Hola Ana, soy Hablo, te llamo con el
  resultado de tu llamada a la clínica…"), then the agent reads the result, answers questions about it,
  and hangs up. On failures it says why and invites them to call again.
- Follow-up calls (consult and callback) go only to the caller's own number, in any mode that places
  calls, never to withheld numbers or Hablo's own (`decideFollowUp`).

## Consequences

- The loop closes: ask in your language → Hablo calls in theirs → you hear and read the result in yours.
