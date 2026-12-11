# ADR 0023 — Replying to Hablo's texts

- Status: accepted
- Date: 2026-12-11

## Context

When a try reaches nobody, Hablo texts the caller why and when it will try again (ADR 0021). Calling Hablo
back to change that plan works (ADR 0022), but people answer a text with a text. "Cancel" or "tomorrow 7"
typed under the message is the natural move, and it is the only one for someone who cannot easily talk on
the phone, a group Hablo exists to serve.

Two constraints shape it:

- **Twilio's own keywords.** On long codes, Advanced Opt-Out answers STOP, CANCEL, END, QUIT,
  UNSUBSCRIBE, HELP, START and similar words itself, and blocks or allows later messages. A bare
  "CANCEL" stops every text to that number, so it cannot be Hablo's "cancel the call" keyword.
- **Texts are not calls.** A text must never start a phone call, and must only affect its sender.

## Decision

- **Inbound SMS webhook**: `POST /twilio/sms`, signed like every Twilio request (ADR 0006).
  - The answer goes back in the response (TwiML `<Message>`): no extra REST call and no Messaging
    credentials needed to reply.
  - An empty `<Response/>` sends nothing. `pnpm twilio:setup --apply` points the number's SMS URL there.
- **What a reply can do** (`application/sms-replies.ts`) is limited to the sender's own **most recent
  pending call** (`pendingFor(From)`):
  - Cancel it.
  - Move it to a time where the call rings (the same rules as ADR 0022: 07:00–20:00 there, at most
    7 days, never in the past).
  - Nothing else: no new missions, no dials, no details beyond the name the caller already got.
- **Understanding the reply**:
  - Plain cancel words in Hablo's languages are matched without the model: CANCELAR, ANULAR, ANNULER,
    and in English "CANCEL CALL", which is not a Twilio keyword.
  - Anything else goes to the model (Muse), with a short prompt that gives the local time there and has
    exactly one tool call to make: `cancel_pending`, `reschedule_pending(localTime)` or `not_understood`.
  - The model has 8 seconds; failing or timing out means "not understood".
- **Twilio keywords are left to Twilio.** Hablo never replies to them. A bare `CANCEL` also cancels the
  pending call, since that is clearly what someone replying "CANCEL" to Hablo's text wants. Twilio
  confirms the opt-out.
- **The retry SMS says how to answer**, in the caller's language: "Responde CANCELAR o una nueva hora,
  como «mañana 7»."
- **Answers** are fixed phrases in the caller's language:
  - Cancelled, or moved (with the time in their zone, ADR 0021).
  - A time Hablo cannot use (and why).
  - Not understood (with the two options).
  - No pending call for this number.
- **Abuse**: 10 texts per number per hour; above that, no reply and no model call.
- **Visible**: replies and answers appear on the live view (`sms` events with `direction`), as bubbles on
  the mission card.
- **Local testing**: `textHablo()` posts a signed incoming SMS, and `pnpm call` has `/sms …`.

## Consequences

- A waiting call can be cancelled or moved without a phone call, in any language Muse reads.
- SMS sender IDs are set by the carrier network and are much harder to forge than caller IDs, but not
  impossible. The damage is bounded to cancelling or moving one pending call of that number, never
  calling anyone or revealing anything new. A per-message reply code would close that gap at the cost of
  simplicity. It is not added for now.
- Replies only work where Hablo can text (US recipients need A2P 10DLC registration; see the README).
  Browser callers have no phone: they use "Call Hablo about this call" (ADR 0022).
