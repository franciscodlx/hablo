# ADR 0014 — A live view of every line of a conversation

- Status: accepted
- Date: 2026-12-11

## Context

A Hablo request is several phone calls: the intake, the call to the target, a consult with the caller,
the callback. The judges, the demo video and the person who asked all need to see what is happening on
each line, as it happens. Transcripts are personal data.

## Decision

- A **conversation** is identified by the CallSid of the intake. Every leg of its mission belongs to it.
- `CallSession` reports each line through `onLine` (caller, Hablo, note, keys; the relay greeting too);
  `CallDesk` publishes them with their leg and conversation, plus `call` started/ended events.
- Missions are announced by a decorator, `LiveMissionRepository`, on every save, as a `MissionView`:
  masked target number, no caller number, consult questions without the answers.
- The dispatcher publishes the SMS it sends.
- `MemoryLiveFeed` keeps a bounded history per conversation (500 events, 2 h, 200 conversations) and
  fans out to watchers; a broken watcher never affects a call. It is a view, not a record.
- `GET /api/live/:conversationId/events?key=…` streams it as **Server-Sent Events**: history first, then
  live events, with a heartbeat. The key is an HMAC of the conversation id (`LIVE_SECRET`), handed only to
  whoever started the conversation. There is no listing.
- **Presenter mode** (`PRESENTER_KEY`): `/present?key=…` follows the latest conversation, for recording
  the demo with real phones.

## Consequences

- The web page shows two lines side by side (you ⇄ Hablo, Hablo ⇄ the target) and the mission card,
  updated live, with each line tagged with its language for screen readers.
