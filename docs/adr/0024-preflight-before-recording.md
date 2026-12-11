# ADR 0024 — Preflight before recording, and a guard on synced settings

- Status: accepted
- Date: 2026-12-11

## Context

The demo video is one continuous live call across several Twilio legs, so every setting has to be right
at once:

- the deployment up and signed;
- the server in `demo` mode with Muse;
- both numbers and the TwiML App pointed at it;
- the account upgraded;
- dialing permissions on;
- no webhook failing.

Each lives in a different place: the server's `.env`, Twilio's Console, the tunnel. Finding a wrong one
on camera costs a take, and on judging day it costs the impression.

The first run of the checks proved the point. The public site was answering **502**: a `deploy --sync-env`
had copied a local `.env` without `LIVE_SECRET` to the server. The production container rightly refused to
boot (ADR 0016) and kept restarting, and nothing said so until someone looked.

## Decision

- **`pnpm preflight`** (`scripts/preflight.ts`, logic in `scripts/lib/preflight.ts` with an injected
  `fetch`, unit-tested) only reads:
  - **env**: the local `.env`, checked with the production rules and compose's fixed settings on top.
  - **deployment**: HTTPS, `/healthz` (503 means draining), `/api/config` (the number shown matches
    `.env`, browser calls, "call me"), and an unsigned webhook that must get 403.
  - **server**, with the presenter key: `/api/insights` now also returns how the server runs. That is
    outbound mode, model, SMS, memory, business hours, retry waits and capacity: settings only, never a
    secret or a number. It is checked against the mode the recording needs (`--mode`, default `demo`).
  - **twilio**:
    - The account is active and not Trial.
    - Each number's voice URL, and Hablo's SMS URL, point at the deployment (from `IncomingPhoneNumbers`).
    - The TwiML App points there too.
    - Dialing permissions: regular numbers on, high-risk off.
    - Error alerts of the last 24 hours, with their codes.
  - **muse** (`--muse`, opt-in because it costs a few tokens): one tiny streamed question, timed to the
    first token like a voice turn.
  - Each check is ✓, ! or ✗, with a fix in plain words. It exits 1 on any ✗.
- **Read-only and secret-free by construction**: GETs plus one unsigned POST that must be refused.
  Twilio credentials go only to Twilio hosts. Details name settings and paths, never values. The tests
  assert all three.
- **Guard on `deploy --sync-env`** (`scripts/check-env.ts`): before copying the `.env`, it runs the same
  production config checks with compose's fixed values. An `.env` the container would refuse is never
  copied, and the reasons are printed by name. This would have prevented the outage above.
- **`docs/REHEARSAL.md`**:
  - Settings for the recording day.
  - A timed dry run of the video script, beat by beat.
  - A table from symptoms, failed checks and Twilio error codes to fixes.
  - The fallback that always works: the same story as a web text call.

## Consequences

- One command before each take says whether to go ahead, and why not.
- A bad `.env` can no longer take the public site down through `--sync-env`. Editing the server's `.env`
  by hand still can; preflight's "reachable" check is the safety net.
- `/api/insights` reveals the running mode and model to whoever has the presenter key, which is the
  presenter. Nothing new is exposed publicly.
- Preflight only reads. It does not place a test call: that costs money and rings a phone. The dry run
  in the rehearsal does that deliberately.
