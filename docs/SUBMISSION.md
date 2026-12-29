# Devpost submission — Hablo

Copy each section into the matching Devpost field. Hablo's number is `+1 978 951 5418`, the "call me"
access code is `HABLO2027` and the demo video is https://youtu.be/Z8DCNDtBLmQ.

---

## Project name

Hablo

## Elevator pitch (200 characters)

Tell Hablo what you need, in your language. It calls the clinic, landlord or school in theirs, gets
through the menu, checks with you mid-call, and calls you back with the result.

## Track

Track 1: The Voice AI Agent

## Testing access

- **Call Hablo:** +1 978 951 5418. Speak English, Spanish, Portuguese or French. Try: _"Hi, I'm Sam.
  Please call Sunrise Family Clinic at +1 415 555 0134 to book a check-up next week."_ Say "yes" when
  Hablo reads the plan back, then hang up: Hablo calls the demo clinic, may call you back on a second
  line to ask for your date of birth, and finally texts and calls you with the result. In this demo
  every mission goes to Sunrise Family Clinic, whatever number you give (a fictional clinic answered by Hablo's own demo
  receptionist), so no real business is ever called.
- **Have Hablo call you:** https://hablo.franciscodlx.dev → _Call me_ → your number and the access code
  **HABLO2027**.
- **No phone needed:** https://hablo.franciscodlx.dev → _Call by typing_. The same agent, webhooks and
  relay socket, in text; the consult and the callback ring the browser tab. Typed calls run on a
  simulated phone network next to the real one, so try as often as you like: they never place a real
  call. A live view shows both phone
  lines side by side. To see a retry, ask for **+1 415 555 0199**, the clinic's busy line: the first try
  is busy, and Hablo tries again a few seconds later. While it waits, **Call Hablo about this call**
  opens a new call as you: Hablo greets you with the pending call, and "cancel it" or "better tomorrow
  at 9" does what it says.
- Code: https://github.com/franciscodlx/hablo (MIT).

### Replay the call from the video

The video (https://youtu.be/Z8DCNDtBLmQ) is one real call. To make the same call yourself, about 5 minutes:

1. Call **+1 978 951 5418** (or use _Call me_ on https://hablo.franciscodlx.dev with the code
   **HABLO2027**). Hablo says it is an AI first.
2. Say what you need, in Spanish or English:
   - _"Soy Amado Hernández. Llama a la clínica Sunrise al +1 415 555 0134. Quiero una cita de chequeo la
     próxima semana, de preferencia el martes en la mañana. Hablan inglés."_
   - _"I'm Sam Lee. Please call Sunrise Family Clinic at +1 415 555 0134 to book a check-up next week,
     Tuesday morning if possible."_
3. If Hablo asks for a number for the clinic, type yours on the keypad and press **#**. If it asks about
   costs or deposits, answer _"no"_.
4. Hablo reads the plan back and asks _"¿Hago la llamada?" / "Shall I make the call?"_ Say **"Sí" /
   "Yes"**, then **"No, eso es todo" / "No, that's all"**, and hang up.
5. Hablo calls the demo clinic (it presses 1 in the menu and talks to Maya). You can follow both lines live
   on the web page. About a minute later **your phone rings**: answer and **stay quiet** until Hablo asks
   its question (_"9:00 or 11:30?"_), then answer (_"A las 9" / "At 9"_).
6. It may ring once more for your **date of birth**; answer it the same way.
7. Hablo calls you back with the booking (Tuesday 9:00 AM and a confirmation code) and texts it to you.

Good to know: Hablo calls back only numbers in the US, Canada and Mexico (+1, +52); from anywhere else,
use _Call by typing_ on the web page, which runs the same conversation with the clinic, the second-line
question and the callback in the browser. Real calls have daily limits against abuse; if Hablo says it
can't place the call right now, use _Call by typing_.

## About the project

### Inspiration

Phone calls are still how most of the world gets things done: booking a doctor, calling the landlord,
the school, the electricity company. For the 280 million people who live in a language that isn't their
own, for older adults, for people with speech or hearing difficulties, and for anyone with phone anxiety,
that one call can block everything else. Live translation still leaves you on the phone, doing the
talking, the waiting and the menus. We wanted to hand the whole call over, from any phone, without an
app.

### What it does

You call Hablo and say what you need in your own words and language. Hablo turns it into a **mission**:
who to call, their number, the language spoken there, the goal, what it may share and what it must not
agree to. It reads the plan back and waits for an explicit "yes".

Then Hablo makes the call **in the other side's language**. It opens by saying it is an AI assistant
calling on your behalf (fixed in code, never left to the model), presses the keys of the phone menu,
stays silent on hold, and doesn't talk to answering machines. When the other side needs something only
you know ("what's the date of birth?"), Hablo asks them to hold, **calls you on a second line in your
language**, and carries your answer back. When it's done, you get a text and a call back with the result:
"Your appointment is Tuesday at 9 AM, confirmation SF-4821."

Real calls don't always connect the first time, so Hablo **doesn't give up after one ring**. A busy line,
no answer or voicemail means it tries again later, at the other side's business hours, which it works
out from the number's time zone. Ask at 11 PM and Hablo says: "They're closed now; I'll call when they
open, Friday at 9." Each retry is texted to you, and the call back comes once, with the result. Call
Hablo again while a call is waiting and it opens with that call: "Cancel it" or "better tomorrow at 7,
they open at 7" is one sentence. Or don't call at all: **reply to the text** with "CANCELAR" or "mañana 7",
and Hablo texts back what it did. You can also say when right away: "call them tomorrow at 10".

Call again and Hablo greets you by name: "Call the clinic again" is one sentence. It only remembers
callers whose number the carrier verifies, says so out loud, and forgets you when you ask.

### How Hablo is different

Letting an AI make a call for you is not a new wish. Google's Ask for Me and Duplex call businesses for
information or bookings, Pine AI handles customer-service calls, and apps like CallBridge and AI Call
place calls in English for people who speak another language. Hablo is built around what those leave
open for the people we have in mind:

- **No app, no smartphone needed.** You call a phone number and talk. An older adult on a landline can
  use it the same way as anyone else, and browser calls and text calls are there for everyone else.
- **You stay in the loop during the call.** When the other side needs something only you know, Hablo
  puts them on hold and calls you on a second line, in your language, instead of guessing or giving up.
- **Real phone systems, real follow-through.** It presses menu keys and waits on hold. It retries busy
  lines at the other side's business hours, lets you cancel or move a waiting call by voice or by
  replying to a text, and calls you back with the result.
- **Both sides, any of four languages.** The caller and the callee can each speak English, Spanish,
  Portuguese or French, in any combination, switching mid-call.
- **Trust enforced in code, measured in CI.** The AI disclosure is the first sentence of every call and
  is fixed in code. Nothing is dialed without a fresh "yes", and toll-fraud guards block premium
  numbers. Evals gate every commit on disclosure, language, barge-in and latency. It is open source
  (MIT).

### How we built it

- **Twilio ConversationRelay** carries every call leg: multilingual speech recognition (the detected
  language arrives with each prompt and Hablo switches with it), text-to-speech per language, barge-in
  with what the caller actually heard, DTMF in and `sendDigits` out. One orchestrator runs four kinds of
  legs on the same protocol: the intake, the mission call, the live consult and the result callback.
- **Twilio Programmable Voice and Messaging**: signed voice webhooks, outbound calls through the REST API
  with answering machine detection and status callbacks, SMS for the result and retries, a signed inbound
  SMS webhook that answers replies with TwiML `<Message>` (respecting Twilio's opt-out keywords), Voice JS SDK access tokens
  for calls from the browser, and STIR/SHAKEN verification to decide whom Hablo may remember.
- **Meta Muse** is the only model: streamed chat completions with tool calls (`draft_mission`,
  `confirm_mission`, `press_keys`, `wait_silently`, `ask_caller`, `report_outcome`, `forget_me`…).
  Tokens go straight to text-to-speech; reasoning effort stays minimal for a fast first word.
- **Node 22 + TypeScript**, hexagonal architecture with ESLint-enforced layer boundaries, SQLite,
  React 19 for the web app (WCAG 2.2 AA, checked with axe), 24 architecture decision records.
- **Retries that survive restarts**: a scheduled try is a mission state in SQLite, swept by the server
  on a timer; every try passes the same dial policy and daily limits again.
- A **simulated phone network** plays Twilio's part (signed webhooks, the relay protocol, menus, hold,
  busy lines, voicemail) so the whole product runs, and is tested, without spending a minute.
- **Production**: one hardened Docker image on a homelab behind its own Cloudflare Tunnel declared with
  OpenTofu; deploys drain calls in progress first.

### Challenges we ran into

- **Barge-in that tells the truth.** When the caller interrupts, the model must remember only what was
  heard, not what it generated. Hablo truncates its own turn to `utteranceUntilInterrupt`, aborts the
  stream, and always closes the reply so the next one doesn't get glued onto it.
- **Talking to phone systems.** A recording must not hear "Hi, I'm an AI calling on behalf of…", hold
  music must not get a reply, and a menu needs keys, not words. Hablo opens lazily (only once a human
  speaks), has quiet turns, and presses keys through `sendDigits`.
- **Asking the caller without a conference bridge.** Instead of merging calls, the mission session puts
  the other side on hold, the consult leg asks the caller, and the answer comes back as a note into the
  mission session.
- **Not becoming a toll-fraud tool.** A service that dials numbers for strangers is a target. Hablo never
  dials premium or high-risk ranges (including the Caribbean area codes that share `+1`), keeps real
  calls for trusted callers, caps calls per caller, per day and globally, and never "calls back" a
  spoofed premium caller ID.

### Accomplishments that we're proud of

- A complete call experience: intake, mission, consult, result, in two languages at once, with every
  line visible live.
- **Evals for the phone line** that gate CI: outcome, AI disclosure as the first words, each side
  hearing its own language, no words to answering machines, zero tokens after a barge-in, and
  first-word latency. A deliberately broken barge-in fails them ("8 tokens after the barge-in").
- Safety by construction: an explicit fresh "yes" enforced in code, the AI disclosure fixed in code,
  signed webhooks and relay handshakes, sealed caller memory (HMAC-keyed, AES-GCM) that only verified
  callers can use or erase.
- 262 API tests, Playwright + axe end to end on desktop and mobile (including a busy clinic that
  Hablo tries again until it answers).

### What we learned

Voice is a different medium: the hard parts are turn-taking, silence and interruptions, not the words.
Writing for the ear (short sentences, numbers in groups, one question at a time), measuring the first
word instead of the full reply, and treating every phone menu and hold as a first-class state mattered
more than any prompt trick.

### What's next for Hablo

- Reach callers on WhatsApp through Twilio, where many of them already live.
- More languages as ConversationRelay voices allow, and a caller-chosen voice.
- Partnerships with community organizations that already help immigrants and older adults with calls.

## Built with

twilio, conversationrelay, twilio-programmable-voice, twilio-messaging, twilio-voice-js-sdk,
meta-muse, typescript, node.js, express, websockets, sqlite, react, vite, playwright, axe-core, docker,
cloudflare-tunnel, opentofu

## Gallery

1. `docs/architecture.png`: architecture
2. `docs/screenshots/2-consult.png`: Hablo asks the caller on a second line while the clinic holds
3. `docs/screenshots/3-result.png`: the result, with both lines
4. `docs/screenshots/1-home.png`: try it from the web
5. `docs/screenshots/5-insights.png`: insights, counts only

## Video

https://youtu.be/Z8DCNDtBLmQ (2:50, one real call; only pauses are cut). Shot list in
[VIDEO.md](VIDEO.md).
