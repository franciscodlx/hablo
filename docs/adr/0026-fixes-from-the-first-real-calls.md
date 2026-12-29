# ADR 0026 — Fixes from the first real calls

- Status: accepted
- Date: 2026-12-24

## Context

The first calls through the real Twilio numbers, after the account was upgraded, showed three problems the
simulated network could not:

1. **The demo clinic was taken for a voicemail.** Hablo dialed the demo receptionist with
   answering-machine detection on. The receptionist answers at once with a recorded-sounding menu
   ("Thank you for calling Sunrise Family Clinic… press 1…"), so Twilio reported `AnsweredBy=machine_start`.
   Hablo hung up after 3 seconds and scheduled a retry with a "voicemail" SMS. Every demo mission failed
   this way.
2. **A forgotten `end_call` left the caller on an open line.** In one browser call Muse said
   "Gracias, Amado. Adiós." without calling `end_call`. The mission only dials once the intake ends, so
   nothing happened until the caller hung up on their own.
3. **A failing model trapped the caller in apologies.** When Muse hit its monthly spend limit (HTTP 429),
   every turn became "Sorry, I'm having a technical problem… say that again", until the call's time limit.
4. **A second question was lost.** The clinic asked two things in a row. The first consult call was still
   saying goodbye when Hablo dialed the second one. The first call's end (and its `completed` status) then
   settled the _new_ question as unreachable, so when the caller answered the second call, Hablo hung up
   on them.
5. **The result callback hung up on the caller.** Answering-machine detection reported `machine_start` for
   a Mexican mobile that a person answered, so Hablo hung up and the caller missed the result.
6. **Replies to texts in Mexico went nowhere.** Texts to Mexican phones arrive from a carrier short code
   (76400), not from Hablo's number, so "Reply CANCELAR" could never be delivered.
7. **The clinic spoke Spanish.** Asked for "la clínica Sunrise", the intake set the clinic's language to
   the caller's, and Maya answered in whatever language she heard, so the demo showed no language bridge.
8. **The result callback reached a voicemail** and Hablo talked to the greeting ("Sorry, I didn't catch
   that"), once detection was off for that leg.

9. **A misheard word switched the caller's language.** "Sí, por favor" came back from speech recognition as
   "2 for 4" tagged English. The session followed it, so the mission, the consult, the callback and the SMS
   went out in English to a Spanish speaker.
10. **Hablo narrated itself and left too early.** On the clinic leg Muse spoke lines like "Acknowledging and
    letting them continue" and "still waiting — standby". It said goodbye before the booking was
    confirmed, and when the clinic then asked for a date of birth, it ended with `needs_caller` instead of
    asking again.

## Decision

1. **No answering-machine detection toward the demo receptionist.** The dispatcher asks for it only when
   the number dialed is not `DEMO_RECEPTIONIST_NUMBER`. That number is Hablo's own, and never a machine.
   Real targets keep detection (ADR 0013, 0021); see also 5.
2. **A goodbye hangs up.** On the legs with the caller (intake, consult, callback), a reply whose last
   words are a farewell (`saysGoodbye`, in all four languages, never a question) ends the call, as if the
   model had called `end_call`. The legs with the clinic keep relying on the model, which also has to
   report the outcome.
3. **Two model failures in a row end the call.** The first failure is still an apology and an invitation
   to repeat. The second says Hablo is unavailable right now, asks the caller to call again later, and
   hangs up. A turn that works resets the count.
4. **Each question rides on its own call.** The consult records the CallSid that carries it. The end, the
   status callback or an answer from another consult call never settles it.
5. **Answering-machine detection where it helps.** On the mission leg to a real target, to retry a
   voicemail. On the result callback with `DetectMessageEnd`: on a voicemail Hablo waits for the beep and
   leaves the result as a message (`voicemailResult`, no model), and a person taken for a machine still
   hears it. Never on the consult, which needs a person now.
6. **Texts say how to answer.** With real SMS, only callers in the same country as Hablo's number (+1) are
   told to reply. Everyone else is told to call Hablo's number to cancel or change the time. When the other
   side needs the caller (`needs_caller`), the result SMS ends with "To decide, call me at …".
7. **The demo clinic speaks only English**, as a US clinic would, and the intake takes the language there
   from the number's country unless the caller says otherwise, never from the caller's own language.

8. **Language follows real sentences.** The session switches to a detected language only for an utterance
   of at least four words, or two on the caller's first sentence. A single word never switches: "Close."
   for "Hola" once flipped a call to English. Asking for another language still
   works: by saying so in a sentence, or through `set_language`.
9. **The mission prompt is explicit.** Every word written is spoken, so no narration and no words with
   `press_keys`/`wait_silently`. No goodbye while the goal is open. A second `ask_caller` is allowed and
   expected (a date of birth after the time).
   The prompt alone did not stop the narration (the next Muse eval still heard "Checking Ana's preference —
   I'll keep holding"). So **while a consult is open, the clinic's words never reach the model**: they are
   kept in the transcript, and Hablo answers at most every 25 s with a fixed line ("Thank you, I'm still
   checking. One moment, please."). The caller's answer arrives as a note and Muse takes the call back. No
   narration is possible, and holds cost no tokens.

10. **Evals that converse.** The first run with Muse failed 0/6: every mission stayed a draft, because the
    fixed scripts said "yes" to whatever Muse asked first. Cases now open with their scripted lines and then
    follow the conversation (`caller.then`: `yes` once a plan is drafted, `done` once confirmed, `answer`
    otherwise). Two checks were added: no narration to the target, and the consult and callback in the
    caller's language. With a real model the harness waits up to 150 s for the mission to end (Muse plays the
    clinic too), a case that expects no confirmed call also passes when no plan was drafted, and the
    language check also counts marks only one language uses (¿ ñ, ã ç, è ê).

11. **Muse's preamble never reaches the phone.** Muse opens many replies with a one-chunk sentence about
    what it will do ("I'll ask Ana for her date of birth."), then the reply proper glued to it with no space.
    - The Muse adapter holds the first chunk and drops it when the next starts glued.
    - On the clinic leg each round is spoken only when complete, and dropped if it called `press_keys` or
      `wait_silently`. On the consult, words next to `relay_answer` are dropped.
    - A quiet-line nudge (5 s on the clinic leg, at most twice) restarts a call where both sides wait, for
      example a menu Muse did not answer.
    - Every Muse reply has a 30 s limit on an explicit timer (derived abort signals can be garbage
      collected before they fire), so a stalled stream can never leave a call mute.
    - The nudge counts from when Hablo's words have been heard (its length at 14 characters a second, plus
      8 s), not from when they were written: on a real phone line a 5 s count fired while the clinic was
      still answering ("Are you still there, Maya?").
    - A preamble sent alone right before a tool is not spoken when the tool is in the leg's
      `preambleTools`: `draft_mission`/`confirm_mission` on the intake, `relay_answer` on the consult,
      `report_outcome` on the clinic leg. Real words next to other tools are kept.
    - Calls to the caller (consult, callback) speak first, the moment they pick up: waiting for their
      "¿Bueno?" left a callback silent when the line did not carry it. They also ring at least 50 s (an
      international call only starts ringing seconds after the dial; 25 s gave a consult "no-answer").
    - A second consult waits until 12 s after the first was settled: dialed seconds after the caller hung
      up, it went straight to their voicemail.
    - With these, the video's case (`es-booking`) passes 10/10 against real Muse: menu, consults in Spanish,
      booking with code, callback.

- Take of 2026-12-29: the consult rang and was answered, but the caller heard almost nothing and hung up
  after 10 s; the clinic then asked for a date of birth nobody could give (`needs_caller`).
  - The recording shows why: the caller said "¿Bueno?" while the greeting played and "Hola" while the
    question played, and each cut Hablo off (`welcomeGreetingInterruptible="speech"`, default
    `interruptSensitivity="high"`). They heard silence, said "Hola" again, and hung up.
  - Calls to the caller now connect with `welcomeGreetingInterruptible="none"` and
    `interruptSensitivity="low"`: the greeting plays whole, and only longer, confident speech cuts a
    reply. What they say over the greeting is not delivered (`reportInputDuringAgentSpeech` defaults to
    `none`), so Hablo goes on by itself 1.2 s after the greeting was heard: it asks the question
    (consult) or tells the result (callback). A quiet line after that is nudged like the clinic's.
  - A consult waits for the previous consult call to hang up, then 6 s more (and still 12 s after the
    previous answer): the next question no longer races the last goodbye.
  - Muse's preambles also come glued inside a single chunk ("I'll check that detail with
    Marco.Thank you…"): the first sentence is held until what follows it is known, and dropped when the
    reply is glued to it. A sentence right before `end_call` is dropped on every leg: `end_call` always
    asks for a goodbye in the next round, so what came before is an announcement ("Confirmaré tu horario
    y colgaré.").
  - `es-booking` against real Muse: 10/10, two consults answered, achieved, no preamble spoken.

## Consequences

- Demo missions reach Maya. The integration test of a phone caller in `demo` mode checks that no
  detection is requested toward the demo number.
- A caller is never left waiting on an open line after a goodbye. The mission is dialed at once.
- A model outage costs each caller two failed turns, not ten minutes.
- `saysGoodbye` can end a call whose last reply ends with "goodbye" while still expecting an answer. A
  closing question ends with "?" and is never matched.
