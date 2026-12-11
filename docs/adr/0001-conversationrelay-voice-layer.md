# ADR 0001 — Twilio ConversationRelay is the voice layer

- Status: accepted
- Date: 2026-12-10

## Context

The hackathon accepts Agent Connect (recommended), ConversationRelay (recommended), Media Streams or Elastic
SIP Trunking. Hablo needs full control of the conversation: streaming tokens, cutting replies on barge-in,
switching languages per reply, keypad input, and (later) two simultaneous AI call legs coordinated by one
orchestrator. The model is Meta Muse, a text model reachable through an OpenAI-compatible API.

## Decision

Use **ConversationRelay**: Twilio runs speech-to-text, text-to-speech, interruption detection and
turn-taking; our server exchanges text with it over a WebSocket.

- Agent Connect fits agents that already live in AWS, Google Cloud, Azure or OpenAI. Ours is our own code.
- Media Streams would make us own the whole audio pipeline (VAD, STT, TTS) for no gain with a text model.
- SIP Trunking needs a SIP-native AI platform.

## Consequences

- Latency budget is spent where we control it: the model's first token. We stream every token to TTS.
- Twilio's `interrupt` message tells us what the caller actually heard (`utteranceUntilInterrupt`), which
  makes ADR 0004 possible.
- Conversation Memory / Conversation Intelligence can be added later on top of the same session.
