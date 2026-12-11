# ADR 0016 — Production: one hardened image, safe profiles, drain before deploys

- Status: accepted
- Date: 2026-12-11

## Context

Hablo must run on a public HTTPS origin that Twilio can reach (webhooks and the ConversationRelay
WebSocket), for months, on a small homelab (nitro-lab) behind Cloudflare Tunnel. Judges should be able
to try it with no account, and a deploy must not cut a call in half: a mission can last minutes and has
up to three legs.

## Decision

- **One image** (`Dockerfile`): the API, the relay socket and the built web app. Multi-stage build; the
  final stage has no compilers and runs as `node`. Compose (`deploy/compose.yaml`) runs it read-only,
  without capabilities, with `no-new-privileges`, pids and memory limits, a SQLite volume, and the port
  bound to `127.0.0.1` only. Hablo's own Cloudflare Tunnel publishes `hablo.franciscodlx.dev` (ADR 0018).
- **Production profiles** decided by `OUTBOUND_MODE`, checked at boot (`main/config.ts`):
  - `simulated`, the public showcase: web text calls run the real webhooks, sockets and sessions against
    the simulated phone network. No telephony costs; the rule brain is allowed.
  - `demo` and `live` place real calls, so real people must hear Muse: production refuses the rule brain
    there. `live` also needs trusted callers (ADR 0017).
  - Always: `TWILIO_SIGNATURE=enforce`, an `https` `PUBLIC_BASE_URL`, and a `LIVE_SECRET` of 32+
    characters so live-view links survive restarts.
- **Signatures stay on without a Twilio account.** In `simulated` mode with no auth token, the process
  signs its simulated webhooks with a random token only it knows, so `/twilio/*` and `/relay` reject
  every outside request in the showcase too.
- **Client addresses behind the proxies.** `TRUST_PROXY=loopback, uniquelocal` trusts cloudflared and
  Docker's port proxy, so rate limits key on the caller's address that Cloudflare appended to
  `X-Forwarded-For`; values a client forges further left are ignored.
- **Drain.** On `SIGTERM` the desk stops taking new callers (they hear "busy"), `/healthz` answers 503,
  and calls in progress, with their missions' outbound legs, get `DRAIN_SECONDS` (50 in compose, inside
  a 60 s `stop_grace_period`) to end. Only then do the relay sockets close and SQLite flush.
- **Proof before deploy.** `pnpm container:smoke` builds the image and checks that it refuses unsafe
  settings (no live secret, signatures off, live calls for anyone, real callers on the rule brain), runs
  it hardened, runs `pnpm smoke --mission` against it (security headers, unsigned webhook and relay
  handshake refused, live view locked, a whole text-call mission), then stops it and checks the drain.
  CI runs the same script.
- **Deploy** (`pnpm deploy:homelab [--sync-env]`): copies the sources, builds on the server and waits
  for the health check. The first deploy writes a showcase `.env` with random secrets. `pnpm smoke`
  checks the public origin without placing calls.
- **Twilio wiring as code**: `pnpm twilio:setup` (dry run by default) points the numbers and the TwiML
  App at the deployment and reports the account's dialing permissions.

## Consequences

- The same image runs locally, in CI and on the homelab; the smoke test proves each profile's guard.
- A deploy waits for at most 50 s of calls; a longer call is cut, which `MAX_CALL_SECONDS` and the
  drain message make rare and visible in the logs.
- The relay handshake signature is checked against `wss://{host}/relay` and its `https` form. The exact
  URL Twilio signs behind Cloudflare is confirmed with the first real call (logged when rejected).
