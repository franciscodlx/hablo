# CLAUDE.md — Hablo

Twilio Voice AI Hackathon (Track 1). Voice agent on **Twilio ConversationRelay** + **Meta Muse** (the only
model: do not propose other LLMs). Caller tells Hablo which phone call to make for them; Hablo builds a
confirmed _mission_, then makes the outbound call in the target's language and records the outcome.

- Submission materials must be in **English**: README, ADRs, code, commits. Chat with the owner in Spanish.
- Built **by iterations** (roadmap in README). At the end of each one: `pnpm check` green, give the owner a
  ready commit message; the owner commits (no auto-commits).
- Commands: `pnpm check` (typecheck, lint, prettier, tests) · `pnpm test:coverage` · `pnpm demo` ·
  `pnpm dev` + `pnpm call` (Twilio simulator, ADR 0008).
- Layers (ESLint-enforced): domain ← application ← presentation/infrastructure ← main. `CallSession`
  never imports Twilio or WebSocket code.
- `OUTBOUND_MODE=simulated` (default) runs the outbound call against an in-process phone network with the
  demo receptionist (ADR 0008/0010); `demo`/`live` use Twilio REST (ADR 0009).
- A mission has up to three outbound legs (`?mission=…&leg=mission|consult|callback`): the target, a live
  consult with the caller while the target holds (ADR 0011), and the result callback + SMS (ADR 0012).
- Web app in `apps/web` (React 19 + Vite, port 7311 in dev; the API serves `apps/web/dist`). E2E: `pnpm e2e`
  (Playwright + axe, port 7319, simulated network + rule brain). Live view over SSE (ADR 0014, 0015).
- Production (ADR 0016): one hardened image (`Dockerfile`, `deploy/`), `pnpm container:smoke` before any
  deploy, `pnpm deploy:homelab` only when the owner asks (nitro-lab). Public entrance owned by this repo
  (ADR 0018): own Cloudflare Tunnel + DNS in `deploy/infra` (OpenTofu). Never run `infra:apply`/`tofu apply`,
  never read `*.tfstate`/`*.tfvars` or print `tofu output tunnel_token`: the owner applies. Boot refuses unsafe production settings in `main/config.ts`: do not relax them. Deploys drain.
- Toll fraud (ADR 0017): every dial path checks `isHighRiskDestination`; `live` only for
  `LIVE_TRUSTED_CALLERS`; global daily caps. `pnpm twilio:setup` changes the Twilio account only with `--apply`.
- Memory (ADR 0019): only verified caller IDs (`callerIsVerified`); stored sealed (`SqliteCallerMemory`);
  learned when a mission ends, never from the conversation; `forget_me` always available.
- Evals (ADR 0020): `pnpm eval` (rules, free; also a gate in `test/integration/evals.test.ts`).
  `pnpm eval --model=muse` costs tokens: only when the owner asks. Insights: `/insights?key=PRESENTER_KEY`.
- Retries (ADR 0021): busy/no-answer/voicemail → `scheduled` → tried again by the sweep
  (`MissionDispatcher.dialDue`); live calls wait for business hours (`domain/business-hours.ts`). Simulated
  busy line for demos/E2E: `+1 415 555 0199` (busy on the first try). Evals run with `RETRY_MAX_ATTEMPTS=1`.
- Pending calls (ADR 0022): verified callers and web clients (`canManagePending`) hear their pending call
  in the greeting; `cancel_pending`/`reschedule_pending`, `draft_mission.callAtLocal` (local time there,
  07:00–20:00, ≤ 7 days); web "Call Hablo about this call" = `POST /api/text-calls {continueFrom}`.
- Text replies (ADR 0023): `POST /twilio/sms` → `SmsReplies` (cancel words, Muse reads times, Twilio
  keywords never answered, only the sender's pending call). Local: `textHablo()` / `pnpm call` `/sms …`.
- Preflight (ADR 0024): `pnpm preflight [--mode=demo] [--muse]` read-only checks (env, deployment, server
  settings via presenter key, Twilio account, Muse with `--muse` = tokens: only when the owner asks).
  `deploy --sync-env` runs `scripts/check-env.ts` first. Runbook: `docs/REHEARSAL.md`.
- Typed calls next to real calls (ADR 0025): typing clients are `client:hablo-text-…` (`isTextClient`),
  browser voice `client:hablo-web-…` (`isHabloClient` = both). In every mode typed missions stay on the
  simulated network (`decideDial` → `simulated`, `TypedCallRouter` in `main/container.ts`), don't count
  toward dial limits, and retry in seconds (`Config.textRetry`).
- Real-call fixes (ADR 0026): no AMD toward `DEMO_RECEPTIONIST_NUMBER`; `endsOnGoodbye` (intake, consult,
  callback) hangs up after `saysGoodbye`; two model failures in a row → `unavailable` line + hang up;
  consults carry their CallSid (`consultCallMatches`); AMD only on the mission leg; real SMS: only
  `textRepliesFrom` (+1) callers are told to reply, others to call; callback AMD `DetectMessageEnd` →
  `voicemailResult`; demo clinic English-only.
- Recording (ADR 0027): `RECORD_CALLS=true` (filming only, default off) records real legs two-channel;
  `pnpm recordings:fetch [--hours=2] [--delete]` → `recordings/` (git-ignored).
- Visual system (ADR 0028): tokens at the top of `apps/web/src/styles.css` (use them, no raw values);
  Atkinson Hyperlegible self-hosted; SVG icons in `components/Icon.tsx` (no emoji); `Conversation`
  `captions` prop = presenter stage. E2E axe waits for finite animations.
- Submission (English): `docs/SUBMISSION.md` (Devpost text, filled in: number, "call me" code,
  video https://youtu.be/Z8DCNDtBLmQ), `docs/VIDEO.md` (script), `docs/architecture.svg/.png`, `pnpm screenshots` → `docs/screenshots/`.
- Port 7310 (API), 7318 (container smoke). Secrets only in `.env` (gitignored): never print their values.
- ConversationRelay protocol reference: https://www.twilio.com/docs/voice/conversationrelay/websocket-messages
- better-sqlite3 pinned to 12.4.1 (13.x crashes on Node 22.12).
