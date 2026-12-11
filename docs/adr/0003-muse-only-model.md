# ADR 0003 — Meta Muse is the only model; an offline rule brain stands in without a key

- Status: accepted
- Date: 2026-12-10

## Context

The owner decided Hablo uses Meta Muse for everything. Voice needs a fast first token; Muse Spark's default
reasoning effort delays it by seconds. Development, CI and the judges' local runs must work without a key.

## Decision

- `MuseLanguageModel` calls `POST {MUSE_BASE_URL}/chat/completions` with `stream: true`, tools as
  OpenAI-style functions, `reasoning_effort: minimal` by default and a small `max_completion_tokens`.
  `tool_choice` is left at `auto` (Muse rejects other values). Text deltas are yielded as they arrive;
  tool calls are assembled by `index` and yielded at the end of the stream.
- No retries inside a call: a retried answer arrives too late. The session apologizes out loud instead.
- `RuleLanguageModel` (LLM_PROVIDER=rules, or auto without `MUSE_API_KEY`) runs the intake flow with a few
  rules (English/Spanish). It exists for the demo, the simulator and integration tests, never for production
  (the production config refuses to start without Muse).
- Prompts are written for the ear: plain sentences, one question at a time, numbers digit by digit.

## Consequences

- The `LanguageModel` port stays provider-neutral; swapping models is a new adapter.
- Every turn logs `firstTokenMs` so model settings can be tuned with data (`/api/stats`).
