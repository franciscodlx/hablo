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
      MD[MissionDispatcher<br/>dial policy · notify]
      CB[ConsultBroker<br/>ask · answer · note]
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
      TW[Twilio REST + SMS · simulated network]
    end
    V --> H --> D
    CR <--> R --> S
    D --> S --> T --> M
    S --> MU
    S -.offline.-> RB
    T --> DB
    D --> TK
    D --> MD --> TW
    S --> CB --> MD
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
   (`voicemail`, retried, step 5); otherwise TwiML connects ConversationRelay **without** a welcome greeting and a
   ticket with purpose `mission`.
4. The mission session waits for the callee's first words, says the fixed AI-disclosure opening, and lets
   Muse continue with the goal. `report_outcome` completes the mission; `end_call` hangs up.
5. `POST /twilio/outbound/status?mission=…` ends tries that got no outcome (`busy`, `no-answer`,
   `failed`, `canceled`, `completed`). `MissionDispatcher.tryFailed` schedules another try for `busy`,
   `no-answer`, `voicemail` and `hablo-busy` while the retry rules allow it (`scheduled`, ADR 0021), or
   fails the mission. A status whose `CallSid` is not the current try's is ignored.

Session kinds, chosen by the ticket's purpose: `intake` (someone calls Hablo), the three outbound legs of
a mission (`mission`, `consult`, `callback`, all on `/twilio/outbound?mission=…&leg=…`) and
`receptionist` (the demo clinic, ADR 0010).

## Real-world calls (ADR 0011–0013)

- **Phone menus and hold.** `press_keys` → `sendDigits`; `wait_silently` → a quiet turn (empty
  `last: true`, no fallback line). The opening line is spoken lazily, with the first real words, so it is
  never said to a recording.
- **Live consult.** `ask_caller` → `ConsultBroker` records the question and the dispatcher places a
  `consult` leg to the caller. That session asks in the caller's language and `relay_answer`s; the broker
  delivers the answer to the attached mission session with `CallSession.onNote` (a bracketed note).
  Unanswered or machine-answered consults become an "unreachable" note.
- **Telling the caller.** When the mission is over, `MissionDispatcher.notify` runs once (`notifiedAt`):
  SMS summary through `Messenger` (`callerSummary` + details, in the caller's language) and a `callback`
  leg that reads the result.

## The web and the live view (ADR 0014, 0015)

- `CallSession.onLine` → `CallDesk` publishes `line` and `call` events per conversation (the intake
  CallSid); `LiveMissionRepository` publishes every mission change as a `MissionView`; the dispatcher
  publishes SMS. `MemoryLiveFeed` keeps a bounded history and fans out.
- `GET /api/live/:id/events?key=…` (SSE) with HMAC keys per conversation; `/api/live/latest` for the
  presenter.
- `WebPhone` gives each typing browser a `client:hablo-text-…` address: it dials the intake through the
  real webhook and relay, and the simulated network hands the consult and callback legs to it
  (`takeOver`). With Twilio, the Voice JS SDK does the same with real audio (`TwilioVoiceTokens`,
  `client:hablo-web-…`).
- Typed calls next to real calls (ADR 0025): in `demo`/`live`, `TypedCallRouter` sends typed missions
  (`PlaceCallRequest.simulated`, from `decideDial`) and legs to typing clients to the simulated network,
  and everything else to Twilio REST. `dialsSince` counts real dials only; typed retries keep simulated
  waits (`Config.textRetry`).
- `CallMe` places an outbound intake to a typed number (access code + rate limits).
- `apps/web` (React 19 + Vite) folds the SSE events with a pure reducer (`lib/live.ts`) and renders the
  two lines and the mission card.

## Production (ADR 0016, 0017)

```text
caller ─▶ Twilio ─▶ Cloudflare edge ─▶ cloudflared (nitro-lab) ─▶ 127.0.0.1:7310 ─▶ hablo container
                                                                   (read-only, no caps, user node)
```

- `main/config.ts` decides the profile at boot and refuses unsafe production settings: signatures
  always enforced (a per-boot token signs the simulated network when there is no Twilio account), an
  https origin, a stable `LIVE_SECRET`, Muse for real callers, trusted callers for `live`.
- `decideDial` / `decideFollowUp` / `CallMe` never reach high-risk destinations; `live` targets only for
  trusted callers (others reach the demo clinic); global daily caps count dials in the mission store.
- `SIGTERM` → `CallDesk.startDraining()`: new callers hear "busy", `/healthz` is 503, calls in progress
  get `DRAIN_SECONDS`, then sockets close and SQLite flushes.

## Memory, evals and insights (ADR 0019, 0020)

- `CallDesk.answer` checks `callerIsVerified` (STIR/SHAKEN A or "call me"), recalls the profile, greets
  by name and briefs the intake prompt; `MissionDispatcher.notify` teaches the profile when a mission
  ends (`rememberMission`, pure). `SqliteCallerMemory` keys by HMAC and seals with AES-256-GCM.
- `scripts/lib/evals.ts` runs `evals/cases.json` against fresh real servers and scores each case;
  `domain/insights.ts` aggregates missions for `/api/insights` (counts only).

## Calls that span days (ADR 0021)

- `domain/retry-policy.ts` (`planRetry`, `planFirstCall`) decides when to try again. It uses
  `domain/business-hours.ts`: weekdays 9:00–16:45 in the number's time zone(s), unknown countries
  always open. Hours apply only when `keepsHours` (a live call to the real place).
- A closed place at the "yes": `confirm_mission` asks `MissionDispatcher.firstTryAt` and Hablo says when
  it will call; `dispatch` stores the mission `scheduled` (`closed`) instead of dialing.
- Every scheduled try texts the caller why and when (`retrySms`, caller's time zone). The callback and
  final SMS come once, when the mission is over.
- `Container.startRetrySweep` runs `MissionDispatcher.dialDue` every `RETRY_POLL_SECONDS`: due missions
  from `MissionRepository.dueBefore`, never overlapping, not while draining.

## Pending calls (ADR 0022)

- `CallDesk.answer`/`profile` load `MissionRepository.pendingFor(caller)` when `canManagePending`
  (verified number or `client:hablo-web-…`). The greeting names the first pending call
  (`pendingGreeting`), and the intake prompt lists them all.
- Intake tools `cancel_pending` and `reschedule_pending` check ownership and status.
  `draft_mission(callAtLocal)` sets `chosenAt`. `domain/chosen-time.ts` turns a local wall clock into
  an instant (07:00–20:00 there, ≤ 7 days).
- `MissionDispatcher.dispatch` schedules a future `chosenAt` as `requested` (no SMS), and dials a due
  one without the business-hours check.
- Web: `POST /api/text-calls {continueFrom: {conversationId, key}}` → `WebPhone.start` dials again as
  the client that started that conversation.

## Text replies (ADR 0023)

- `POST /twilio/sms` (signed) → `SmsReplies.receive({from, body})` → TwiML `<Message>` or `<Response/>`.
- Twilio keywords (STOP, HELP, CANCEL…) get no reply; a bare CANCEL also cancels the pending call.
- Plain cancel words skip the model. Other replies go to the model with tools `cancel_pending`,
  `reschedule_pending(localTime)` and `not_understood` (8 s timeout). Times use `chooseTime`
  (ADR 0022).
- Only `pendingFor(from)[0]` can change; 10 texts per number per hour. Replies appear on the live feed
  (`sms` with `direction`).

## Latency

`CallSession` reports, per turn, `firstTokenMs` (end of the caller's speech → first token sent to TTS)
and `turnMs`. `/api/stats` exposes p50/p95 over a sliding window. Muse runs with
`reasoning_effort: minimal` and a small completion budget for voice.

## Data

SQLite (`missions` table: indexed columns + the aggregate as JSON). Tickets live in memory for the
seconds between webhook and handshake. Phone numbers are masked in logs.
