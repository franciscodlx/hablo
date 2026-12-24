# Rehearsal — before recording the video and before judging

The video ([VIDEO.md](VIDEO.md)) is one continuous live call, so anything misconfigured shows on camera.
This page gets everything ready, rehearses the script, and says what to do when something breaks.
`pnpm preflight` (ADR 0024) does the checking: it only reads and never prints a secret.

## 1. A few days before

1. **Twilio account upgraded** (a trial account only calls verified numbers and plays a trial message).
   Two voice numbers: Hablo's and the demo clinic's. If the caller's phone is a US number, SMS needs A2P
   10DLC registration. A Mexican phone, as in the script, does not.
2. **`.env` complete**. Start from `.env.example`:
   - `OUTBOUND_MODE=demo`, plus `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_PHONE_NUMBER`,
     `DEMO_RECEPTIONIST_NUMBER`.
   - `MUSE_API_KEY`.
   - `LIVE_SECRET` (`openssl rand -hex 32`) and `PRESENTER_KEY` (`openssl rand -hex 16`). Without them
     the production container refuses to boot.
   - For browser calls: `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET` and `TWILIO_TWIML_APP_SID`.
   - For "call me": `CALL_ME_CODE`.
3. **Point Twilio at the deployment and deploy**:
   ```bash
   pnpm twilio:setup --apply          # voice + texts webhooks, TwiML App
   pnpm deploy:homelab --sync-env     # refuses an .env the container would not boot with
   pnpm preflight                     # everything ✓ (or ! you understand)
   pnpm preflight --muse              # also times Muse's first token (a few tokens)
   ```

## 2. Settings for the recording day

| Setting                | Value       | Why                                                                                     |
| ---------------------- | ----------- | --------------------------------------------------------------------------------------- |
| `OUTBOUND_MODE`        | `demo`      | Every mission rings the demo clinic, never a real business.                             |
| `RETRY_BUSY_SECONDS`   | `30`        | Only if you film a retry: the next try comes on camera.                                 |
| `MAX_CONCURRENT_CALLS` | `5` or more | The consult scene has three calls at once.                                              |
| `MEMORY_ENABLED`       | `true`      | The "welcome back" scene. Call once before, from the same phone, to be remembered.      |
| `RECORD_CALLS`         | `true`      | Clean two-channel audio of every leg, the clinic included (ADR 0027). **Filming only.** |

After changing them: `pnpm deploy:homelab --sync-env`, then `pnpm preflight` again.

**After filming:** `pnpm recordings:fetch --delete` (WAVs + `index.json` in `recordings/`, removed from
Twilio), then set `RECORD_CALLS=false` and deploy again before anyone else calls. The screen recording
can be silent: the audio comes from the recordings, lined up by their start times.

## 3. Dry run (twice, timed)

1. Open the presenter view, `https://hablo.franciscodlx.dev/present?key=PRESENTER_KEY`, full screen in
   the browser you record. Phone on speaker, close to the mic.
2. Run the script of [VIDEO.md](VIDEO.md) end to end. Check each beat:
   - Line 1 fills in as you talk.
   - The mission card appears at the read-back.
   - Line 2 opens with the menu and the 🔢 1 key.
   - The banner rings for the consult, and your phone rings.
   - The card turns ✅ and the SMS arrives.
   - The callback speaks Spanish.
3. Time it. The script fits 2:50 when the call is not interrupted by silences longer than ~2 s.
4. Open `/insights?key=PRESENTER_KEY`. The rehearsal calls show up, which is good B-roll.
5. Run `pnpm preflight` once more: the alerts line should still say "no errors".

## 4. When something breaks

| Symptom or check                            | Likely cause → fix                                                                                                                         |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Site shows **502**, preflight "reachable ✗" | The container is restarting: a setting it refuses. `ssh nitro-lab 'docker logs --tail 20 hablo-app-1'` names it; fix `.env`, deploy again. |
| "local .env ✗ … LIVE_SECRET"                | Add `LIVE_SECRET` (`openssl rand -hex 32`). `deploy --sync-env` refuses until it is there.                                                 |
| "signatures ✗"                              | `TWILIO_SIGNATURE` is not `enforce` on the server: never record like that.                                                                 |
| "phone number ✗"                            | The server's `.env` lacks `TWILIO_PHONE_NUMBER` or differs from yours: `deploy --sync-env`.                                                |
| "outbound mode ✗"                           | `OUTBOUND_MODE` on the server is not `demo`.                                                                                               |
| "account type ✗ Trial"                      | Upgrade the account; trial calls only reach verified numbers.                                                                              |
| "voice → (another URL)"                     | `pnpm twilio:setup --apply`.                                                                                                               |
| Alert **11200**                             | Twilio could not reach a webhook: the tunnel or the container was down at that moment. Check `/healthz`.                                   |
| Alert **13227** / **21215**                 | Dialing permissions for that country are off (Console → Voice → Geo permissions).                                                          |
| Alert **21610**                             | The phone replied STOP: text START to Hablo's number to receive texts again.                                                               |
| Alert **30034**                             | US recipient, unregistered number: A2P 10DLC is needed for SMS to US phones.                                                               |
| Alert **64106**                             | A reply in a language without TTS settings: report it; Hablo declares every supported language.                                            |
| Hablo answers but says nothing              | Muse is down or slow: `pnpm preflight --muse`. The caller hears an apology, never silence. Retake later.                                   |
| The clinic does not ring                    | `pnpm preflight`: demo clinic voice URL, dialing permissions, global daily limit (50 real dials a day).                                    |

**Fallback that always works:** record the same story as a text call on the web, from the home page with
_Call by typing_. Same agent, same webhooks and relay socket, and the consult and callback ring the tab.
It works with the server in `demo` mode (ADR 0025) and never places a real call.
For a retry on camera, ask for the clinic's busy line, `+1 415 555 0199`.
