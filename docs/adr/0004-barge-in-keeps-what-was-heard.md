# ADR 0004 — Barge-in: abort the reply and keep only what the caller heard

- Status: accepted
- Date: 2026-12-10

## Context

Callers interrupt, change their minds and pile up sentences. A naive agent keeps generating after the
caller cut in, and its history claims the caller heard a full answer they never heard. The next turn then
builds on information the caller does not have.

## Decision

- On `interrupt`, the reply being generated is aborted (the model stream gets an `AbortSignal`), and the
  last assistant message is cut where speech stopped, using ConversationRelay's `utteranceUntilInterrupt`.
  The match is word-based (case and punctuation insensitive, because TTS normalizes text); if it cannot be
  located, the heard text is trusted as-is. A marker `[caller interrupted here]` tells the model.
- A new caller utterance also aborts the reply in progress. Utterances are queued; when several pile up,
  only the newest triggers a reply, which sees all of them.
- An aborted reply is always closed with `last: true`, or ConversationRelay would glue the next reply to it.
- Unexecuted tool calls of an aborted round are dropped: the history never holds a call without a result.

## Consequences

- Covered by unit tests (`call-session.test.ts`) and over the wire (`call-flow.test.ts`).
