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
    end
    V --> H --> D
    CR <--> R --> S
    D --> S --> T --> M
    S --> MU
    S -.offline.-> RB
    T --> DB
    D --> TK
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

## Latency

`CallSession` reports, per turn, `firstTokenMs` (end of the caller's speech → first token sent to TTS)
and `turnMs`. `/api/stats` exposes p50/p95 over a sliding window. Muse runs with
`reasoning_effort: minimal` and a small completion budget for voice.

## Data

SQLite (`missions` table: indexed columns + the aggregate as JSON). Tickets live in memory for the
seconds between webhook and handshake. Phone numbers are masked in logs.
