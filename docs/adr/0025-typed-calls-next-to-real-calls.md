# ADR 0025 — Calls by typing next to real calls

- Status: accepted
- Date: 2026-12-24

## Context

Judges try Hablo in three ways: by phone (the real number), from the browser with real audio (Voice JS
SDK), and **by typing** on the web page, with no phone and no microphone (ADR 0015). Calls by typing ran on
the simulated phone network, so they only existed when the whole server was in `simulated` mode.

The recording and judging need the server in `demo` mode, so that phone and browser calls reach the demo
clinic through Twilio. Switching to `demo` switched calls by typing off. The first preflight against the
real deployment flagged it ("call by typing: off"), while the submission tells judges to try exactly that,
including the clinic's busy line and "Call Hablo about this call".

Sending typed calls through Twilio instead would not work and would not be wise:

- their consult and callback must ring the browser tab, which only the simulated network can do;
- every typed test would cost real dials and eat the global daily cap (ADR 0017);
- the busy line is a simulated scenario.

## Decision

Calls by typing live on the simulated network **in every mode that places calls**. In `demo` and `live`
both networks run side by side.

- **Who is typing.** Typing clients get their own address, `client:hablo-text-…`. Browser voice clients
  keep `client:hablo-web-…`. Both are issued and authenticated by Hablo (`isHabloClient`), so both may
  manage pending calls and be called back. Only typing clients are `isTextClient`. The address is stored as
  the mission's requester, so the routing survives restarts and scheduled retries.
- **The rule, in the domain** (`decideDial`): a typing client's mission dials its target as asked,
  flagged `simulated`. It is never rerouted to the demo number, never keeps business hours, and is not
  held to the daily limits. `off` still dials nothing.
- **The dial, in the composition root**: the dispatcher marks those dials (`PlaceCallRequest.simulated`).
  `TypedCallRouter` sends them, and any leg addressed to a typing client (consult, callback), to the
  simulated network. Everything else goes to Twilio REST.
- **Limits count real dials only**: `dialsSince` leaves typing clients out, so a judge typing all day
  never blocks a real phone call.
- **Retries**: typed calls keep the simulated waits (30 s after no answer, 15 s after busy) in every
  mode (`Config.textRetry`). Real calls keep their minutes. In `simulated` mode both use the configured
  `RETRY_*` values, as before.
- **SMS**: unchanged. Browser clients get no texts.
- **Signatures**: the simulated network signs its webhooks with the server's own Twilio auth token, so
  production keeps refusing unsigned requests (ADR 0016).

## Consequences

- One deployment in `demo` mode serves all three ways to try Hablo. Preflight shows "call by typing: on".
- Typed calls cost Muse tokens but no Twilio money. They stay rate limited per IP (`WEB_CALLS_PER_IP`) and
  capped in number of clients (ADR 0015).
- A typed mission's retry, after a restart, still takes the simulated network. Its tab is gone by then,
  so the callback reaches the simulated caller, as in `simulated` mode.
- Tests: the full typed mission over HTTP and WebSocket runs in both `simulated` and `demo` modes, with
  a stand-in Twilio that must see no call. A phone caller's mission in `demo` must go out through Twilio
  to the demo number. Plus unit tests for the rule, the router, the dial count and the retry waits.
