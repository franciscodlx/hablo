# Hablo — "Tell me what you need. I'll make the call."

Hablo is a voice AI agent you **call so that it makes a phone call for you**: to a clinic, a landlord, a
school, a utility. You explain what you need in your own language, Hablo reads the plan back, and after
your "yes" it calls them in _their_ language, handles the conversation, and calls you back with the result.

Built for the **Twilio Voice AI Hackathon — Track 1: The Voice AI Agent**, on **Twilio ConversationRelay**,
powered by **Meta Muse**.

**Who it is for:** the 280 million people who live in a language that isn't their own, older adults,
people with speech or hearing difficulties, and anyone who dreads phone calls. Phone calls are still how
most of the world gets things done, so they shouldn't be a barrier.

> Status: **iteration 2 of 7**: the intake call _and_ the outbound mission call work end to end
> (see [Roadmap](#roadmap)).

```text
👩 Hola, soy Ana Ruiz. Llama a la clínica del doctor Lee al +1 415 555 0134, hablan inglés. Quiero una cita…
🤖 Entendido. Llamo a la clínica del doctor Lee por ti. ¿Hago la llamada?
👩 Sí, por favor.                                   … Ana hangs up, Hablo dials the clinic …
   🏥 Sunrise Family Clinic, this is Maya speaking. How can I help you?
   🤖 Hello, this is Hablo, an AI assistant calling on behalf of Ana Ruiz. I'm calling to book a check-up…
   🏥 Sure. I have Tuesday at 9:00 AM or Thursday at 10:30 AM. Which works better?
   🤖 Tuesday at 9:00 AM works well. Please book it under Ana Ruiz.
   🏥 You're all set: Tuesday at 9:00 AM for Ana Ruiz. Your confirmation code is SF-4821.
🗂  Mission completed · achieved: Booked Tuesday at 9:00 AM, confirmation SF-4821.
```

## How it works

```mermaid
sequenceDiagram
    actor Caller
    participant Twilio as Twilio Voice + ConversationRelay
    participant Hablo as Hablo server (Node/TS)
    participant Muse as Meta Muse

    Caller->>Twilio: dials the Hablo number
    Twilio->>Hablo: POST /twilio/voice (signed)
    Hablo-->>Twilio: TwiML <Connect><ConversationRelay> + single-use ticket
    Twilio-->>Caller: greeting (in the caller's probable language)
    Twilio->>Hablo: WebSocket /relay (signed) → setup(ticket)
    loop every turn
        Caller->>Twilio: speaks (or types on the keypad)
        Twilio->>Hablo: prompt {voicePrompt, lang}
        Hablo->>Muse: stream chat completion (+ tools)
        Muse-->>Hablo: tokens / tool calls
        Hablo-->>Twilio: text tokens (lang) → TTS
        Caller--)Twilio: barges in
        Twilio->>Hablo: interrupt {utteranceUntilInterrupt}
        Note over Hablo: abort generation, keep only what was heard
    end
    Hablo->>Hablo: draft_mission → read-back → explicit "yes" → confirm_mission
    Hablo-->>Twilio: end {reason}

    Note over Hablo: the intake hangs up → the mission is dialed
    Hablo->>Twilio: REST Calls.json (Url, StatusCallback, MachineDetection)
    Twilio->>Hablo: POST /twilio/outbound?mission=… (signed, AnsweredBy)
    Hablo-->>Twilio: TwiML <ConversationRelay> (no greeting: wait for "hello")
    Twilio->>Hablo: prompt "Sunrise Clinic, how can I help?"
    Hablo-->>Twilio: fixed AI disclosure + goal (in the target's language)
    Hablo->>Hablo: report_outcome → mission completed
    Twilio->>Hablo: status callback (busy / no-answer / completed)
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
- **Builds a mission with tools** (`draft_mission`, `confirm_mission`, `cancel_mission`, `set_language`,
  `end_call`) and **never acts without a fresh, explicit "yes"**, enforced in code
  ([ADR 0005](docs/adr/0005-explicit-confirmation.md)).
- **Keypad input** for exact phone numbers (`1 4 1 5 … #`).
- **Fails gracefully**: if the model fails, the caller hears an apology, never silence.
- **Locked down**: signed webhooks and relay handshake, single-use session tickets, a concurrency cap and
  a maximum call length ([ADR 0006](docs/adr/0006-twilio-request-authentication.md)).
- **Makes the call for you** ([ADR 0009](docs/adr/0009-outbound-mission-call.md)): when the intake hangs
  up, Hablo dials the target, waits for them to answer, **discloses it is an AI calling on your behalf
  (fixed in code)**, pursues the goal in their language within the limits you set, and records a
  structured outcome (`achieved`, `partial`, `not_achieved`, `needs_caller` + details). Answering
  machines, busy lines and no-answers fail the mission cleanly.
- **Never calls who it shouldn't**: outbound modes `simulated` / `demo` / `live` / `off`; live calls only
  to allowed country codes, never to the caller or Hablo itself, with a daily limit per caller.
- **A demo receptionist to call** ([ADR 0010](docs/adr/0010-demo-receptionist.md)): Maya, of the
  fictional Sunrise Family Clinic, answers a second Twilio number in demo mode, so nobody real is called.

## Quick start (no Twilio account, no API key)

Requirements: Node 22.12+, pnpm 12.

```bash
pnpm install
pnpm demo        # Spanish intake call → Hablo calls the clinic in English → outcome (simulated)
pnpm check       # typecheck + lint + format + 109 tests
```

Talk to it by typing, as if you were on the phone:

```bash
cp .env.example .env            # set TWILIO_SIGNATURE=off for local only, or set TWILIO_AUTH_TOKEN
pnpm dev                        # http://localhost:7310
pnpm call --from +525512345678
#   type to speak · /keys 5551234# keypad · /interrupt barge in · /lang es-MX text · /quit
```

Without `MUSE_API_KEY` the server uses an offline rule brain (English/Spanish) so everything runs for free.
With `MUSE_API_KEY` it uses Muse.

## Connect a real phone number

1. Upgrade your Twilio account (trial accounts can't use ConversationRelay) and buy a voice number.
2. Expose the server over HTTPS (Cloudflare Tunnel or ngrok) and set `PUBLIC_BASE_URL` to that origin.
3. Fill in `.env`: `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`, `MUSE_API_KEY`.
4. In the Twilio Console, set the number's **A call comes in** webhook to `POST {PUBLIC_BASE_URL}/twilio/voice`.
5. Call the number.

Outbound calls (`OUTBOUND_MODE`):

- `demo`: buy a second number, set its webhook to `POST {PUBLIC_BASE_URL}/twilio/receptionist`, and put it
  in `DEMO_RECEPTIONIST_NUMBER`. Every mission calls the demo clinic.
- `live`: Hablo calls the real target. Enable only the countries you need in Twilio's **Voice Geographic
  Permissions** and keep `OUTBOUND_ALLOWED_PREFIXES` in line with them.

## Configuration

See [`.env.example`](.env.example). Highlights:

| Variable                                             | Default              | Purpose                                                                       |
| ---------------------------------------------------- | -------------------- | ----------------------------------------------------------------------------- |
| `MUSE_API_KEY` / `MUSE_MODEL`                        | — / `muse-spark-1.3` | The model. Without a key: offline rule brain.                                 |
| `MUSE_REASONING_EFFORT`                              | `minimal`            | Keeps the first token fast enough for voice.                                  |
| `TWILIO_AUTH_TOKEN`                                  | —                    | Validates `X-Twilio-Signature` on webhooks and the relay handshake.           |
| `TWILIO_SIGNATURE`                                   | `enforce`            | `off` only for local development; production refuses it.                      |
| `TRANSCRIPTION_LANGUAGE`                             | `multi`              | Detect the caller's language on every utterance.                              |
| `TTS_PROVIDER` / `TTS_VOICE`                         | Twilio defaults      | Pick ConversationRelay voices.                                                |
| `OUTBOUND_MODE`                                      | `simulated`          | `simulated`, `demo` (call the receptionist), `live` (call the target), `off`. |
| `DEMO_RECEPTIONIST_NUMBER`                           | —                    | Second Twilio number for `demo` mode.                                         |
| `OUTBOUND_ALLOWED_PREFIXES` / `OUTBOUND_DAILY_LIMIT` | `+1,+52` / `5`       | Live-call rules.                                                              |
| `OUTBOUND_MACHINE_DETECTION`                         | `true`               | Hang up on answering machines.                                                |
| `MAX_CONCURRENT_CALLS` / `MAX_CALL_SECONDS`          | `5` / `600`          | Anti-abuse limits.                                                            |

## Architecture

Hexagonal (ports and adapters), Node 22 + TypeScript (strict), layer boundaries enforced by ESLint.
Details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and the [ADRs](docs/adr).

```
apps/api/
  src/domain/          missions (lifecycle, outcome), dial policy, transcript, languages, phrases
  src/application/     CallSession, CallDesk, MissionDispatcher, personas (intake, mission, receptionist), tools
  src/infrastructure/  Muse (streaming), rule brain, SQLite, tickets, Twilio REST, simulated phone network
  src/presentation/    webhooks (voice, outbound, status, receptionist), TwiML, ConversationRelay socket
  src/shared/          Twilio request signatures
  src/main/            config + composition root
  scripts/             pnpm call, pnpm demo
  test/                unit + integration (real HTTP + WebSocket)
```

## Quality

- 109 tests (Vitest): domain, call session (barge-in, preemption, tool loops, failures, time limit,
  opening line), tools, dispatcher and dial policy, adapters (Muse, Twilio REST, SQLite), and full calls
  over HTTP + WebSocket through the Twilio simulator, including the two-agent outbound call, answering
  machines, busy and no-answer. ~97 % line coverage.
- Husky: `lint-staged` (Prettier) on commit, Conventional Commits (commitlint), `pnpm check` on push.

## Roadmap

1. ✅ **Intake call**: ConversationRelay server, streaming + barge-in, multilingual, mission tools, security, simulator.
2. ✅ **The outbound call**: Hablo dials the target in their language with the mission as its brief, outcome reporting, dial policy, demo receptionist, simulated phone network.
3. Fill in `.env`: `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`, `MUSE_API_KEY`.
4. In the Twilio Console, set the number's **A call comes in** webhook to `POST {PUBLIC_BASE_URL}/twilio/voice`.
5. Call the number.

Outbound calls (`OUTBOUND_MODE`):

- `demo`: buy a second number, set its webhook to `POST {PUBLIC_BASE_URL}/twilio/receptionist`, and put it
  in `DEMO_RECEPTIONIST_NUMBER`. Every mission calls the demo clinic.
- `live`: Hablo calls the real target. Enable only the countries you need in Twilio's **Voice Geographic
  Permissions** and keep `OUTBOUND_ALLOWED_PREFIXES` in line with them.

## Configuration

See [`.env.example`](.env.example). Highlights:

| Variable                                             | Default              | Purpose                                                                       |
| ---------------------------------------------------- | -------------------- | ----------------------------------------------------------------------------- |
| `MUSE_API_KEY` / `MUSE_MODEL`                        | — / `muse-spark-1.3` | The model. Without a key: offline rule brain.                                 |
| `MUSE_REASONING_EFFORT`                              | `minimal`            | Keeps the first token fast enough for voice.                                  |
| `TWILIO_AUTH_TOKEN`                                  | —                    | Validates `X-Twilio-Signature` on webhooks and the relay handshake.           |
| `TWILIO_SIGNATURE`                                   | `enforce`            | `off` only for local development; production refuses it.                      |
| `TRANSCRIPTION_LANGUAGE`                             | `multi`              | Detect the caller's language on every utterance.                              |
| `TTS_PROVIDER` / `TTS_VOICE`                         | Twilio defaults      | Pick ConversationRelay voices.                                                |
| `OUTBOUND_MODE`                                      | `simulated`          | `simulated`, `demo` (call the receptionist), `live` (call the target), `off`. |
| `DEMO_RECEPTIONIST_NUMBER`                           | —                    | Second Twilio number for `demo` mode.                                         |
| `OUTBOUND_ALLOWED_PREFIXES` / `OUTBOUND_DAILY_LIMIT` | `+1,+52` / `5`       | Live-call rules.                                                              |
| `OUTBOUND_MACHINE_DETECTION`                         | `true`               | Hang up on answering machines.                                                |
| `MAX_CONCURRENT_CALLS` / `MAX_CALL_SECONDS`          | `5` / `600`          | Anti-abuse limits.                                                            |

## Architecture

Hexagonal (ports and adapters), Node 22 + TypeScript (strict), layer boundaries enforced by ESLint.
Details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) and the [ADRs](docs/adr).

```
apps/api/
  src/domain/          missions (lifecycle, outcome), dial policy, transcript, languages, phrases
  src/application/     CallSession, CallDesk, MissionDispatcher, personas (intake, mission, receptionist), tools
  src/infrastructure/  Muse (streaming), rule brain, SQLite, tickets, Twilio REST, simulated phone network
  src/presentation/    webhooks (voice, outbound, status, receptionist), TwiML, ConversationRelay socket
  src/shared/          Twilio request signatures
  src/main/            config + composition root
  scripts/             pnpm call, pnpm demo
  test/                unit + integration (real HTTP + WebSocket)
```

## Quality

- 109 tests (Vitest): domain, call session (barge-in, preemption, tool loops, failures, time limit,
  opening line), tools, dispatcher and dial policy, adapters (Muse, Twilio REST, SQLite), and full calls
  over HTTP + WebSocket through the Twilio simulator, including the two-agent outbound call, answering
  machines, busy and no-answer. ~97 % line coverage.
- Husky: `lint-staged` (Prettier) on commit, Conventional Commits (commitlint), `pnpm check` on push.

## Roadmap

1. ✅ **Intake call**: ConversationRelay server, streaming + barge-in, multilingual, mission tools, security, simulator.
2. **The outbound call**: Hablo dials the target in their language with the mission as its brief, and a built-in demo receptionist to call.
3. **Real-world calls**: phone menus (DTMF), hold, patching the caller in (conference), callback with the result + SMS summary.
4. **Web**: call from the browser (Voice JS SDK), live dual transcript, a page for judges to trigger a call.
5. **Production**: real number, deployment on the homelab behind Cloudflare Tunnel, anti-fraud limits, CI.
6. **Memory & insight**: remember returning callers, summaries, evals for latency and interruptions.
7. **Submission**: demo video, architecture diagram, Devpost write-up.

## License

[MIT](LICENSE)
