# Architecture

## Layers

```mermaid
flowchart LR
    subgraph Twilio
      V[Voice webhook] --- CR[ConversationRelay<br/>STT · TTS · turn-taking]
    end
    subgraph presentation
      H[http-app<br/>signed webhooks · TwiML]
      R[relay-connection<br/>WebSocket ↔ session]
    end
    subgraph application
      D[CallDesk<br/>answer · open · capacity]
      MD[MissionDispatcher<br/>dial policy · status]
      S[CallSession<br/>turns · barge-in · tools]
      T[intake tools]
    end
    subgraph domain
      M[Mission] --- TR[Transcript] --- L[Language · Phone · Latency]
    end
    subgraph infrastructure
      MU[Muse streaming]
      RB[Rule brain]
      DB[(SQLite)]
      TK[Tickets]
      TW[Twilio REST · simulated network]
    end
    V --> H --> D
    CR <--> R --> S
    D --> S --> T --> M
    S --> MU
    S -.offline.-> RB
    T --> DB
    D --> TK
    D --> MD --> TW
```

Dependencies point inward only: `presentation → application → domain`, `infrastructure → application/domain`,
and `main` wires everything (ESLint enforces it).

## A call, step by step

1. **Webhook** `POST /twilio/voice` (signature checked). `CallDesk.answer` checks capacity, guesses the
   language from the country code and issues a single-use ticket. TwiML connects the call to
   ConversationRelay with every supported `<Language>`, keypad detection and the ticket as `<Parameter>`.
2. **Relay handshake** `GET /relay` (Upgrade, signature checked). The first message must be `setup`
   carrying the ticket of that CallSid (10 s timeout). `CallDesk.open` creates the `CallSession`.
3. **Turns.** Each final `prompt` goes to `CallSession.onCallerSpeech`: language detection, queueing,
   then a model round streamed token by token to TTS (`text` messages with `lang`). Tool calls run between
   rounds (max 4) and their results feed the next round. The reply is closed with `last: true`.
4. **Barge-in.** `interrupt` aborts the stream and cuts the last reply to `utteranceUntilInterrupt`.
5. **Keypad.** `dtmf` digits are collected until `#` and passed to the model as typed input.
6. **End.** `end_call` (or the time limit) speaks a goodbye, waits for it to play, and sends `end` with a
   reason. Twilio then requests `POST /twilio/voice/ended`, answered with `<Hangup/>`.

## The mission call (ADR 0009)

1. The intake socket closes → `CallDesk.release` → `MissionDispatcher.afterIntake`: the confirmed mission
   passes `decideDial` (mode, countries, self/loop, daily limit) and is marked `calling`.
2. `OutboundCaller.placeCall`: Twilio REST in `demo`/`live`, `SimulatedPhoneNetwork` in `simulated`.
3. The callee answers → `POST /twilio/outbound?mission=…` (signed). Machines are hung up on
   (`failed: voicemail`); otherwise TwiML connects ConversationRelay **without** a welcome greeting and a
   ticket with purpose `mission`.
4. The mission session waits for the callee's first words, says the fixed AI-disclosure opening, and lets
   Muse continue with the goal. `report_outcome` completes the mission; `end_call` hangs up.
5. `POST /twilio/outbound/status?mission=…` fails missions that ended without an outcome
   (`busy`, `no-answer`, `failed`, `canceled`, `completed`).

Session kinds, chosen by the ticket's purpose: `intake` (someone calls Hablo), `mission` (Hablo calls the
target), `receptionist` (the demo clinic, ADR 0010).

## Latency

`CallSession` reports, per turn, `firstTokenMs` (end of the caller's speech → first token sent to TTS)
and `turnMs`. `/api/stats` exposes p50/p95 over a sliding window. Muse runs with
`reasoning_effort: minimal` and a small completion budget for voice.

## Data

SQLite (`missions` table: indexed columns + the aggregate as JSON). Tickets live in memory for the
seconds between webhook and handshake. Phone numbers are masked in logs.
