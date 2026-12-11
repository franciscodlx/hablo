# ADR 0020 — Evals for the phone line, and insights without personal data

- Status: accepted
- Date: 2026-12-11

## Context

Unit and integration tests prove that the code does what it says. They do not answer the questions a
voice agent lives or dies by: does the mission end right, does the other side hear an AI disclosure
first and their own language, does Hablo shut up the moment someone talks over it, and how long does the
caller wait for the first word. Those must be measured the same way for the rule brain and for Muse.

## Decision

- **Dataset** (`apps/api/evals/cases.json`): phone calls described as data: who calls, in which
  language, what they say in order (with `interrupt: true` to barge in), how the target answers
  (`human`, `busy`, `machine`, `no-answer`) and what must happen.
- **Harness** (`scripts/lib/evals.ts`): every case runs on a fresh real server (webhooks, signed relay
  socket, sessions, simulated phone network). Checks per case: mission status, outcome, failure reason,
  live consult, caller told the result, never dialed without a yes, AI disclosure as the first words to
  the target, each side hears its own language (stopword vote), no words to answering machines, and
  **barge-in**: tokens Hablo still streamed after the interrupt (must be 0). Latency: the
  caller-observed time to the first token, p50/p95.
- **Runs**: `pnpm eval` (rule brain streaming like a model: free, deterministic) writes JSON + Markdown
  reports to `apps/api/evals/reports/`. `pnpm eval --model=muse` runs the same cases on Muse for every
  agent and costs tokens: only on purpose, never in CI.
- **Gate**: `test/integration/evals.test.ts` runs every case with the rule brain (in parallel) inside
  `pnpm check`: all checks pass, zero leaked tokens, first-token p95 under 250 ms. A mutation check
  (removing the abort on interrupt) makes it fail with "8 tokens after the barge-in".
- **Insights** (`domain/insights.ts`, `GET /api/insights?presenter=…`, page `/insights?key=…`): counts
  and latencies only: missions, success rate, outcomes, failure reasons, language pairs, consults,
  first-word p50/p95, barge-ins. No numbers, names or transcripts. Behind the presenter key.

## Consequences

- A regression in barge-in, disclosure or language handling fails CI, not a live call.
- The stopword vote is a heuristic for whole replies, not single words; short replies are not judged.
- Muse runs give comparable reports to the rule brain's, so prompt changes can be measured.
