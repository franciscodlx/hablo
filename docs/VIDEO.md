# Demo video — script and shot list (2:50)

**Final cut:** https://youtu.be/Z8DCNDtBLmQ (2:50). One real call recorded on 2026-12-29: Amado asks in
Spanish, Hablo books Tuesday 9:00 AM with Sunrise Family Clinic in English, asks him twice on a second
line (the time, then his date of birth), and calls back with the result and a text. Call audio comes from
the Twilio recordings (`RECORD_CALLS`), only pauses are cut, English subtitles sit in a side panel, and
the caller's own number is muted and blurred. The memory scene below was left out of the final cut.
The plan below was the starting script.

Judges stop at 3:00 and want **a live call working in the first 10–15 seconds**. Everything below is a
real call on real phones: no mock-ups, no sped-up audio. Narration (VO) is recorded separately and laid
over; the call audio stays audible underneath, with the live view on screen as subtitles.

## Setup (once, before recording)

1. `OUTBOUND_MODE=demo` with two Twilio numbers: Hablo's number and the demo clinic
   (`DEMO_RECEPTIONIST_NUMBER`). `MUSE_API_KEY` set. `pnpm twilio:setup --apply`, then
   `pnpm deploy:homelab --sync-env`.
2. `PRESENTER_KEY` set. On the laptop, open `https://hablo.franciscodlx.dev/present?key=…` full screen
   (light theme, 125 % zoom). It follows the latest call by itself.
3. **The caller's phone** on speaker next to the laptop, screen recorded too (QuickTime/OBS, phone
   mirrored). For the memory scene the number must be verified: a US mobile with STIR/SHAKEN, or start
   both calls with **Call me** from the web page (Hablo dialed it, so it is verified).
4. `pnpm preflight` all ✓, then the timed dry run of [REHEARSAL.md](REHEARSAL.md) (settings for the day,
   what to do when something breaks). Close notifications. Record in one take per scene.

## Script

| Time          | Screen                                                                                                                                                                                   | Audio                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **0:00–0:12** | Phone dialing Hablo; the presenter view shows Line 1 filling in live. Lower third: _Hablo: tell me what you need, I'll make the call._                                                   | Hablo's greeting. Ana: _"Hola, soy Ana Ruiz. Llama a la clínica Sunrise al +1 415 555 0134. Quiero una cita de chequeo la próxima semana."_                                                                                                                                                                                                                                                               |
| 0:12–0:30     | Mission card appears: target, goal, language there: English.                                                                                                                             | Hablo reads the plan back: _"¿Hago la llamada?"_ Ana: _"Sí."_ Hablo: _"Listo, te llamo con el resultado."_ Ana hangs up. **VO:** "Ana lives in a language that isn't her own. Hablo makes the call for her, in English."                                                                                                                                                                                  |
| 0:30–1:05     | Line 2 opens next to Line 1: _Hablo ⇄ Sunrise Family Clinic_. Key press `1` appears.                                                                                                     | Clinic menu, Hablo presses 1. Hablo: _"Hello, this is Hablo, an AI assistant calling on behalf of Ana Ruiz…"_ Maya offers slots, Hablo takes Tuesday 9 AM. **VO (over the clinic audio, lowered):** "Every leg is a Twilio ConversationRelay call. Hablo streams Meta Muse's words straight into speech, presses menu keys, waits on hold, and always says it's an AI first: that line is fixed in code." |
| 1:05–1:35     | Banner: _Hablo is calling you: the other side needs an answer._ Phone rings.                                                                                                             | Maya: _"I need the date of birth."_ Hablo: _"One moment please."_ Ana's phone: _"Hola Ana, estoy con la clínica… ¿Cuál es tu fecha de nacimiento?"_ Ana: _"1 de febrero de 1960."_ Line 2: _"The date of birth is February 1, 1960."_ **VO:** "When they need something only Ana knows, Hablo asks her on a second line, in Spanish."                                                                     |
| 1:35–2:00     | SMS notification on the phone; mission card turns ✅ _Achieved_ with chips _Tuesday 9:00 AM · SF-4821_.                                                                                  | Callback: _"Hola Ana, te llamo con el resultado… Quedó tu cita el martes a las 9."_                                                                                                                                                                                                                                                                                                                       |
| 2:00–2:20     | Phone again (or web _Call me_).                                                                                                                                                          | Hablo: _"Hola de nuevo, Ana. Recuerdo tus llamadas recientes…"_ Ana: _"Llama otra vez a la clínica."_ Hablo: _"¿Hago la llamada?"_ Cut. **VO:** "It remembers only verified callers, says so, and forgets on request."                                                                                                                                                                                    |
| 2:20–2:45     | Architecture diagram (`docs/architecture.png`), then 3 s each: a mission card _Waiting to try again · Next try_ (busy line `+1 415 555 0199`), evals table (`pnpm eval`), insights page. | **VO:** "One orchestrator, four call legs on ConversationRelay, Meta Muse as the brain. Busy or closed? It tries again at their business hours. Evals on every commit check the AI disclosure, both languages, barge-in and the first-word latency. And it won't be a toll-fraud tool: no premium numbers, real calls only for trusted callers."                                                          |
| 2:45–2:55     | Home page with the number and _Call me_. End card: `hablo.franciscodlx.dev` · `+1 978 951 5418` · github.com/franciscodlx/hablo                                                          | **VO:** "Hablo. Tell me what you need. I'll make the call. Try it: call the number on screen."                                                                                                                                                                                                                                                                                                            |

## Editing checklist

- First audible words of the call before 0:05; no logo intro.
- Cut every pause longer than a second (ring tones, hold), but never speed up voices.
- Burn-in captions for VO; the live view already subtitles the call.
- Export 1080p, under 2:58. Upload to YouTube as **Public**, title: _Hablo — a voice AI agent that makes
  phone calls for you (Twilio ConversationRelay + Meta Muse)_. Paste the URL in `docs/SUBMISSION.md`
  and the README.
