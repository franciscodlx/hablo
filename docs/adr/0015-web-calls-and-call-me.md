# ADR 0015 — Three ways to try Hablo from the web

- Status: accepted
- Date: 2026-12-11

## Context

Judges may not dial, and may not have a microphone or a phone handy. Twilio suggests testing from the
browser with the Voice JS SDK, and the rules accept "a hosted trigger/link to initiate an outbound call"
(with credentials if needed). Every option costs money and must resist abuse.

## Decision

The page (`apps/web`, React 19 + Vite, served by the API) shows only what the server can do
(`GET /api/config`):

1. **Call by typing** (`OUTBOUND_MODE=simulated`): `WebPhone` dials Hablo as a web client
   (`client:hablo-web-…`) through the simulated phone network, so the real webhook, relay socket and
   sessions run. The browser speaks on its lines with `POST /api/text-calls/:client/lines/:call/say`.
   Hablo's **consult and callback legs ring the same browser client** (the network's `takeOver` hook), so
   the person on the page answers them. Replies arrive through the live view. No microphone needed;
   optional read-aloud with the Web Speech API.
2. **Call from the browser** (Twilio API key + TwiML App): `POST /api/voice-token` issues a Twilio Access
   Token (HS256 JWT, `cty: twilio-fpa;v=1`) with a voice grant for the TwiML App and incoming calls. The
   device stays registered, so consults and callbacks ring the tab (`decideFollowUp` accepts the
   `client:hablo-web-…` identities Hablo issues). The voice webhook maps the identity to its conversation
   so the page can open the live view. The SDK is loaded only when the call starts.
3. **Call me** (`CALL_ME_CODE`, demo/live): Hablo phones a number typed on the page and starts the
   intake in the chosen language. Guarded by the access code (shared in the submission), country rules,
   Hablo's own numbers, and limits of 3 calls per IP per hour and 2 per number per day.

Every endpoint that costs money is rate limited per IP (`SlidingWindowLimiter`); text calls are capped
by the concurrency limit too. SMS are only sent to phone numbers, never to browser clients.

Accessibility (WCAG 2.2 AA, checked by axe in Playwright on desktop and mobile): landmarks and a skip
link, a polite `role="log"` per transcript (focusable to scroll), each line with its `lang`, large targets,
visible focus, light and dark themes, reduced motion.

## Consequences

- The whole story (intake, menu, consult, booking, callback) is testable end to end in a browser without
  Twilio, which is also what the E2E suite does.
