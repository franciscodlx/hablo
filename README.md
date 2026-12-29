# Hablo — "Tell me what you need. I'll make the call."

Hablo is a voice AI agent you **call so that it makes a phone call for you**: to a clinic, a landlord, a
school, a utility. You explain what you need in your own language, Hablo reads the plan back, and after
your "yes" it calls them in _their_ language: it navigates the phone menu, holds, **calls you on a second
line if they need something only you know**, and finally texts and calls you back with the result. Busy
line, no answer, closed for the night? **It tries again at their business hours** and keeps you posted,
and you can move or cancel a call that is still waiting by calling back or just replying to the text.

Built for the **Twilio Voice AI Hackathon — Track 1: The Voice AI Agent**, on **Twilio ConversationRelay**,
powered by **Meta Muse**.

**Try it:** [hablo.franciscodlx.dev](https://hablo.franciscodlx.dev) (call by typing, no phone needed) ·
**Demo video:** [https://youtu.be/Z8DCNDtBLmQ](https://youtu.be/Z8DCNDtBLmQ) · [Replay the demo call](docs/SUBMISSION.md#replay-the-call-from-the-video) · [Architecture](docs/ARCHITECTURE.md) · [Submission text](docs/SUBMISSION.md)

![Hablo asks the caller on a second line, in Spanish, while the English-speaking clinic holds](docs/screenshots/2-consult.png)

**Who it is for:** the 280 million people who live in a language that isn't their own, older adults,
people with speech or hearing difficulties, and anyone who dreads phone calls. Phone calls are still how
most of the world gets things done, so they shouldn't be a barrier.

> Status: **feature-complete (12 of 12)**: intake, outbound call, phone menus, live consult, result callback
> and SMS, a web app to try it (by typing, from the browser, or "call me") with a live view of every line,
> a hardened production image with toll-fraud guards, memory for returning callers, evals, and calls
> that span days (retries at business hours) that you can move or cancel by voice or by text. See
> [Roadmap](#roadmap).

```text
📞 Ana calls Hablo
👩 Hola, soy Ana Ruiz. Llama a la clínica del doctor Lee al +1 415 555 0134, hablan inglés. Quiero una cita…
🤖 Entendido. Llamo a la clínica del doctor Lee por ti. ¿Hago la llamada?      … "Sí" … Ana hangs up

☎️  Hablo → clinic
   🏥 Thank you for calling Sunrise Family Clinic. For appointments, press 1. For billing, press 2.
   🤖 (presses 1)
   🏥 Sunrise Family Clinic, this is Maya speaking. How can I help you?
   🤖 Hello, this is Hablo, an AI assistant calling on behalf of Ana Ruiz. I'm calling to book a check-up…
   🏥 Sure. I have Tuesday at 9:00 AM or Thursday at 10:30 AM. Which works better?
   🤖 Tuesday at 9:00 AM works well. Please book it under Ana Ruiz.
   🏥 Happy to. Since Ana Ruiz is a new patient, I need the date of birth first.
   🤖 One moment please, let me check with Ana Ruiz.                    (the clinic holds)
❓ Hablo → Ana, on a second line
   🤖 Hola Ana Ruiz, soy Hablo. Estoy en la llamada con la clínica… ¿Cuál es tu fecha de nacimiento?
   👩 Nací el 1 de febrero de 1960.
☎️  Hablo → clinic
   🤖 Thank you for waiting. The date of birth is February 1, 1960.
   🏥 Thank you. You're all set: Tuesday at 9:00 AM for Ana Ruiz. Your confirmation code is SF-4821.
💬 SMS → Ana: Hablo: tu llamada a la clínica del doctor Lee. Quedó tu cita el martes a las 9:00 AM, confirmación SF-4821.
📲 Hablo → Ana: Hola Ana Ruiz, soy Hablo, te llamo con el resultado… Quedó tu cita el martes a las 9:00 AM…
```

## How it works

![Architecture: the caller and the callee reach Twilio ConversationRelay and Programmable Voice; the Hablo server streams Meta Muse and places every call leg](docs/architecture.png)

```mermaid
sequenceDiagram
    actor Caller
    participant Twilio as Twilio Voice + ConversationRelay
    participant Hablo as Hablo server (Node/TS)
    participant Muse as Meta Muse
    actor Target as Clinic / landlord / school

    Caller->>Twilio: dials the Hablo number
    Twilio->>Hablo: POST /twilio/voice (signed)
    Hablo-->>Twilio: TwiML <Connect><ConversationRelay> + single-use ticket
    Twilio->>Hablo: WebSocket /relay (signed) → setup(ticket)
    loop every turn
        Caller->>Twilio: speaks (or types on the keypad)
        Twilio->>Hablo: prompt {voicePrompt, lang}
        Hablo->>Muse: stream chat completion (+ tools)
        Hablo-->>Twilio: text tokens (lang) → TTS
        Twilio->>Hablo: interrupt {utteranceUntilInterrupt} (barge-in)
    end
    Hablo->>Hablo: draft_mission → read-back → explicit "yes" → confirm_mission

    Note over Hablo: the intake hangs up → the mission is dialed
    Hablo->>Twilio: REST Calls.json (Url, StatusCallback, MachineDetection)
    Twilio->>Target: rings
    Target->>Hablo: phone menu → press_keys → sendDigits
    Target->>Hablo: "Maya speaking, how can I help?"
    Hablo-->>Target: fixed AI disclosure + goal (in their language)
    Target->>Hablo: "I need the date of birth"
    Hablo->>Twilio: consult leg to the caller (ask_caller), target holds
    Twilio->>Caller: Hablo asks in the caller's language → relay_answer
    Hablo-->>Target: note → "Thank you for waiting. It is February 1, 1960."
    Hablo->>Hablo: report_outcome → mission completed
    Hablo->>Caller: SMS summary + callback leg, in the caller's language
```

What works so far:

- **Answers in the caller's language**: greeting guessed from the country code, then multilingual speech
  recognition switches Hablo to the language the caller actually speaks (English, Spanish, Portuguese,
  French).
- **Streams Muse's tokens straight to text-to-speech** and measures time-to-first-token per turn
  (`/api/stats`, p50/p95).
- **Handles barge-in properly**: stops generating, and the conversation history keeps only what the
  caller heard ([ADR 0004](docs/adr/0004-barge-in-keeps-what-was-heard.md)). Sentences that pile up get
  one answer.
- **Never acts without a fresh, explicit "yes"**, enforced in code
  ([ADR 0005](docs/adr/0005-explicit-confirmation.md)). Keypad input for exact phone numbers.
- **Makes the call for you** ([ADR 0009](docs/adr/0009-outbound-mission-call.md)): waits for them to
  answer, **discloses it is an AI calling on your behalf (fixed in code)**, pursues the goal in their
  language within the limits you set, and records a structured outcome (`achieved`, `partial`,
  `not_achieved`, `needs_caller` + details). Never leaves a message on an answering machine.
- **Doesn't give up after one ring** ([ADR 0021](docs/adr/0021-calls-that-span-days.md)): busy, no
  answer or voicemail → it **tries again later**, up to 3 times within 3 days. Calls to real places wait
  for **their business hours** (time zone from the number): ask at 11 PM and Hablo says "they're closed
  now, I'll call when they open, Friday 9:00 AM". Each retry is texted to you with the reason and the
  time, in your language and time zone; the callback comes once, with the result.
- **You stay in charge of waiting calls** ([ADR 0022](docs/adr/0022-managing-pending-calls.md)): call
  Hablo again and it opens with "your call to the clinic is still pending, I'll try Friday at 9: change
  it, cancel it, or call someone else?". "Cancel it" or "better tomorrow at 7, they open at 7" is one
  sentence. You can also say when at the start ("call them tomorrow at 10"). Times are the place's local
  time, never at night, at most a week ahead. Only verified numbers and Hablo's own web clients can touch
  pending calls, so a spoofed caller ID can't cancel yours.
- **Or just answer the text** ([ADR 0023](docs/adr/0023-replies-to-texts.md)): reply CANCELAR (CANCEL
  CALL, ANNULER…) or a time like "mañana 7" to the retry SMS; Muse reads the reply and Hablo texts back
  what it did. A text can only cancel or move the sender's own waiting call, never place one, and
  Twilio's STOP/HELP keywords stay Twilio's.
- **Handles real phone systems** ([ADR 0013](docs/adr/0013-phone-menus-and-hold.md)): presses keys in
  phone menus, stays silent on hold, and never introduces itself to a recording.
- **Asks you mid-call** ([ADR 0011](docs/adr/0011-live-consult-instead-of-conference.md)): when they need
  something only you know, Hablo puts them on hold, **calls you on a second line in your language**,
  and comes back with your answer. Two AI call legs, one orchestrator.
- **Tells you the result** ([ADR 0012](docs/adr/0012-result-callback-and-sms.md)): an SMS summary and a
  callback in your language, once per mission.
- **Never calls who it shouldn't**: outbound modes `simulated` / `demo` / `live` / `off`; live calls only
  to allowed country codes, never to the caller or Hablo itself, with a daily limit per caller.
- **A demo clinic to call** ([ADR 0010](docs/adr/0010-demo-receptionist.md)): Maya, of the fictional
  Sunrise Family Clinic, behind a phone menu, answers a second Twilio number in demo mode.
- **Try it on the web** ([ADR 0015](docs/adr/0015-web-calls-and-call-me.md)): call by typing (no Twilio
  needed, in every mode, [ADR 0025](docs/adr/0025-typed-calls-next-to-real-calls.md); the consult and
  callback ring your tab), call from the browser with the Voice JS SDK, or have
  Hablo call your phone. A **live view** shows both phone lines side by side and the mission card as it
  happens ([ADR 0014](docs/adr/0014-live-view.md)). Accessible (WCAG 2.2 AA, checked with axe).
- **Locked down**: signed webhooks and relay handshake, single-use session tickets, a concurrency cap and
  a maximum call length ([ADR 0006](docs/adr/0006-twilio-request-authentication.md)). Fails gracefully:
  if the model fails, the caller hears an apology, never silence.

## Quick start (no Twilio account, no API key)

Requirements: Node 22.12+, pnpm 12.

```bash
pnpm install
pnpm demo        # the whole story above, in text, through the real server + simulated phone network
pnpm check       # typecheck + lint + format + 165 unit/integration tests
pnpm e2e         # Playwright + axe: the whole mission in a browser, desktop and mobile
```

Use the web app (call by typing; the consult and the callback ring your tab):

```bash
cp .env.example .env            # set TWILIO_SIGNATURE=off for local only, or set TWILIO_AUTH_TOKEN
pnpm dev                        # API on http://localhost:7310
pnpm web                        # web app on http://localhost:7311 (or `pnpm build` and the API serves it)
```

Or from the terminal:

```bash
pnpm call --from +525512345678
#   type to speak · /keys 5551234# keypad · /interrupt barge in · /lang es-MX text · /quit
```

Without `MUSE_API_KEY` the server uses an offline rule brain (English/Spanish) so everything runs for free.
With `MUSE_API_KEY` every agent (Hablo, the demo clinic, the simulated caller) uses Muse.

## Connect a real phone number

Step by step in [docs/DEPLOY.md](docs/DEPLOY.md). In short: upgrade the Twilio account, buy a number (two
for `demo` mode), deploy behind HTTPS, fill `.env`, and let `pnpm twilio:setup --apply` point the numbers
and the TwiML App at `PUBLIC_BASE_URL`.

Outbound calls (`OUTBOUND_MODE`):

- `demo`: every mission calls the demo clinic (the second number); consults and callbacks call you.
- `live`: Hablo calls the real target, only for `LIVE_TRUSTED_CALLERS` (ADR 0017). Enable only the
  countries you need in Twilio's **Voice Geographic Permissions**.

From the web:

- **Call from the browser**: an API key (`TWILIO_API_KEY_SID`/`SECRET`) and a TwiML App whose Voice URL is
  `POST {PUBLIC_BASE_URL}/twilio/voice` (`TWILIO_TWIML_APP_SID`).
- **Call me**: set `CALL_ME_CODE` (demo or live mode) and share it with the judges.
- **Presenter view**: set `PRESENTER_KEY` and open `/present?key=…` to follow the latest call live.

## Deployment

```bash
pnpm container:smoke             # the image as deployed: refuses unsafe settings, hardened, a whole mission, drain
pnpm infra:apply                 # Hablo's own Cloudflare Tunnel + DNS record (OpenTofu, deploy/infra)
pnpm deploy:homelab [--sync-env] [--tunnel]  # build on the homelab, start app + tunnel connector, health check
pnpm smoke                       # checks a running server (SMOKE_URL); --mission runs a text-call mission
pnpm twilio:setup [--apply]      # numbers (voice + texts) + TwiML App → the deployment; dialing permissions
pnpm preflight [--muse]          # read-only: is everything ready to record? (docs/REHEARSAL.md)
pnpm eval [--model=muse]         # evals: outcomes, disclosure, languages, barge-in, latency (Muse costs tokens)
pnpm screenshots                 # regenerates docs/screenshots/ (README and Devpost gallery)
```

## Configuration

See [`.env.example`](.env.example). Highlights:

| Variable                                                  | Default              | Purpose                                                                        |
| --------------------------------------------------------- | -------------------- | ------------------------------------------------------------------------------ |
| `MUSE_API_KEY` / `MUSE_MODEL`                             | — / `muse-spark-1.3` | The model. Without a key: offline rule brain.                                  |
| `MUSE_REASONING_EFFORT`                                   | `minimal`            | Keeps the first token fast enough for voice.                                   |
| `TWILIO_AUTH_TOKEN`                                       | —                    | Validates `X-Twilio-Signature` on webhooks and the relay handshake.            |
| `TWILIO_SIGNATURE`                                        | `enforce`            | `off` only for local development; production refuses it.                       |
| `TRANSCRIPTION_LANGUAGE`                                  | `multi`              | Detect the caller's language on every utterance.                               |
| `TTS_PROVIDER` / `TTS_VOICE`                              | Twilio defaults      | Pick ConversationRelay voices.                                                 |
| `OUTBOUND_MODE`                                           | `simulated`          | `simulated`, `demo` (call the receptionist), `live` (call the target), `off`.  |
| `DEMO_RECEPTIONIST_NUMBER`                                | —                    | Second Twilio number for `demo` mode.                                          |
| `OUTBOUND_ALLOWED_PREFIXES` / `OUTBOUND_DAILY_LIMIT`      | `+1,+52` / `5`       | Live-call rules.                                                               |
| `LIVE_TRUSTED_CALLERS`                                    | anyone (dev)         | Callers whose missions dial real targets; required for `live` in production.   |
| `OUTBOUND_GLOBAL_DAILY_LIMIT` / `CALL_ME_DAILY_LIMIT`     | `50` / `30`          | Real dials per day across everyone (ADR 0017).                                 |
| `OUTBOUND_MACHINE_DETECTION`                              | `true`               | Hang up on answering machines.                                                 |
| `RETRY_MAX_ATTEMPTS` / `RETRY_HORIZON_HOURS`              | `3` / `72`           | Tries per mission, and how long after the "yes" they may go on (ADR 0021).     |
| `RETRY_AFTER_SECONDS` / `RETRY_BUSY_SECONDS`              | `1800` / `600`       | Wait after no answer or voicemail / a busy line (seconds in `simulated`).      |
| `OUTBOUND_BUSINESS_HOURS`                                 | `true`               | Live calls wait for weekdays 9:00–16:45 where they ring.                       |
| `SMS_ENABLED`                                             | `true`               | Text the caller the result (US recipients need A2P 10DLC).                     |
| `TWILIO_API_KEY_SID` / `_SECRET` / `TWILIO_TWIML_APP_SID` | —                    | Calls from the browser (Voice JS SDK).                                         |
| `CALL_ME_CODE`                                            | —                    | Enables "call me" on the web page (demo/live).                                 |
| `PRESENTER_KEY` / `LIVE_SECRET`                           | — / random per boot  | Presenter view; signing key of live-view links.                                |
| `MAX_CONCURRENT_CALLS` / `MAX_CALL_SECONDS`               | `5` / `600`          | Anti-abuse limits.                                                             |
| `MEMORY_ENABLED`                                          | `true`               | Remember verified returning callers for 90 days (ADR 0019).                    |
| `TRUST_PROXY` / `DRAIN_SECONDS`                           | `loopback` / `30`    | Client addresses behind proxies; how long a deploy waits for calls (ADR 0016). |

## Architecture

Hexagonal (ports and adapters), Node 22 + TypeScript (strict), layer boundaries enforced by ESLint.
Details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and the [ADRs](docs/adr).

```
apps/web/             React 19 + Vite: home, live conversation view (two lines + mission card), presenter
apps/api/
  src/domain/          missions (lifecycle, outcome, consults), dial policy, transcript, languages, phrases
  src/application/     CallSession, CallDesk, MissionDispatcher, ConsultBroker, personas, tools
  src/infrastructure/  Muse (streaming), rule brain, SQLite, tickets, Twilio REST + SMS, simulated phone network
  src/presentation/    webhooks, TwiML, ConversationRelay socket, web API (text calls, voice tokens, call me, SSE)
  src/shared/          Twilio request signatures
  src/main/            config + composition root
  scripts/             pnpm call, pnpm demo, pnpm smoke, pnpm twilio:setup, pnpm eval, pnpm preflight
  evals/               eval cases (reports/ is generated)
deploy/                compose (hardened app + tunnel connector), deploy, container smoke test, infra/ (OpenTofu)
```

## Quality

- 262 API tests (Vitest): domain, call session (barge-in, preemption, tool loops, quiet turns, keys, notes,
  failures, time limit, lazy opening), tools, dispatcher and dial policy, consult broker, adapters (Muse,
  Twilio REST + SMS, SQLite), and full missions over HTTP + WebSocket through the simulated phone network:
  phone menu, live consult, unreachable caller, answering machines, busy, no-answer, SMS and callback;
  retries at business hours (time zones, weekends, horizon, late statuses, the clinic's busy line);
  pending calls (cancel, move, chosen times across DST, only the owner, verified callers only); text
  replies (keywords, Muse-read times, Twilio keywords, rate limit, signed webhook); preflight (read-only,
  secrets never leave for non-Twilio hosts) and the production `.env` guard;
  the web API with the live view over SSE; production config, toll-fraud guards and drain; caller
  memory (sealed storage, verified callers only, forget me). ~97 % line coverage.
- Evals (`pnpm eval`, ADR 0020): scripted calls through the real server, scored on outcome, AI
  disclosure, each side's language, barge-in (tokens after the interrupt) and first-word latency. They
  gate `pnpm check` with the rule brain; `pnpm eval --model=muse` measures Muse with the same cases.
- Playwright + axe (`pnpm e2e`, desktop and mobile): the whole mission driven from the browser, a busy
  clinic tried again until it answers, calling Hablo back to cancel a waiting call, keypad,
  presenter view, and no WCAG 2.2 AA violations on any screen.
- `pnpm container:smoke`: the production image refuses unsafe settings, runs hardened and completes a
  whole mission; CI (GitHub Actions through a shared hub) runs it with the checks, E2E and a secret scan.
- Husky: `lint-staged` (Prettier) on commit, Conventional Commits (commitlint), `pnpm check` on push.

## Roadmap

1. ✅ **Intake call**: ConversationRelay server, streaming + barge-in, multilingual, mission tools, security, simulator.
2. ✅ **The outbound call**: mission brief, AI disclosure, outcome reporting, dial policy, demo receptionist, simulated phone network.
3. ✅ **Real-world calls**: phone menus (DTMF), hold, live consult with the caller on a second line, result callback + SMS.
4. ✅ **Web**: call by typing, call from the browser (Voice JS SDK), "call me", live view of every line, presenter view, Playwright + axe.
5. ✅ **Production**: hardened image, homelab deployment behind its own Cloudflare Tunnel (OpenTofu), safe profiles, drain, toll-fraud guards, Twilio setup script, CI. (Real number: pending the account upgrade.)
6. ✅ **Memory & insight**: remember verified returning callers (sealed, forget on request), evals for outcomes, disclosure, languages, barge-in and latency, insights page.
7. ✅ **Submission**: architecture diagram, screenshots (`pnpm screenshots`), Devpost write-up
   ([docs/SUBMISSION.md](docs/SUBMISSION.md)) and video script ([docs/VIDEO.md](docs/VIDEO.md)).
8. ✅ **Calls that span days**: retries for busy lines, no answer and voicemail, business hours from the
   number's time zone, "they're closed, I'll call when they open", SMS updates, the demo clinic's busy line.
9. ✅ **Pending calls**: Hablo greets you with what is still waiting; cancel or move it in one sentence
   (phone or "Call Hablo about this call" on the web), or choose the time when you ask.
10. ✅ **Text replies**: answer the retry SMS with CANCELAR or a new time ("mañana 7"); signed inbound
    webhook, Muse reads the reply, TwiML answer, Twilio keywords left alone, `pnpm call` `/sms`.
11. ✅ **Rehearsal**: `pnpm preflight` (read-only checks of the deployment, server settings, Twilio account
    and Muse), `deploy --sync-env` refuses an `.env` production would not boot with, and
    [docs/REHEARSAL.md](docs/REHEARSAL.md) (dry run and troubleshooting).
12. ✅ **Typed calls next to real calls**: calls by typing stay on the simulated network in every mode, so
    one server in `demo` mode serves phone, browser and typed calls; typed calls never cost a real dial
    ([ADR 0025](docs/adr/0025-typed-calls-next-to-real-calls.md)). Plus fixes from the first real calls: answering-machine
    detection only toward real targets, a goodbye hangs up, a failing model ends the call politely, each
    consult question tied to its own call, texts that say how to answer from any country, results left on voicemail, an English-only demo clinic. And `RECORD_CALLS` for filming the video
    ([ADR 0027](docs/adr/0027-recording-calls-for-the-demo-video.md)). And a visual system: tokens, Atkinson Hyperlegible, a switchboard for the lines, live captions for the presenter view
    ([ADR 0028](docs/adr/0028-visual-system.md)) ([ADR 0026](docs/adr/0026-fixes-from-the-first-real-calls.md)).

## License

[MIT](LICENSE)
