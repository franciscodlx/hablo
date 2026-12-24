# ADR 0027 — Recording calls for the demo video

- Status: accepted
- Date: 2026-12-24

## Context

The demo video must let judges hear a real call. A screen recording with the laptop microphone only
catches the caller's phone on speaker. The best part never rings on that phone: Hablo and the clinic
talk between two Twilio numbers, with the phone menu and the key press. The first take also came out
silent: the recorder had no microphone selected.

## Decision

- **`RECORD_CALLS=true`** (default `false`) starts a two-channel Twilio recording of every real call leg
  as its relay session opens: the intake, the mission leg (Hablo on one channel, the clinic on the
  other), the consult and the result callback (`TwilioCallRecorder`, `POST .../Calls/{sid}/Recordings`).
  - The demo receptionist's own session is not recorded: it is the other end of the mission leg, already
    in its two channels.
  - Calls by typing never reach Twilio (ADR 0025), so they are never recorded.
  - Only in `demo`/`live` with a Twilio account. A recording that fails to start is logged and never
    touches the call.
- **`pnpm recordings:fetch [--hours=2] [--out=recordings] [--delete]`** downloads the WAVs with an
  `index.json` (start times, direction, masked numbers) to line them up with a silent screen recording.
  `--delete` removes them from Twilio afterwards. `recordings/` is git-ignored.
- **It is loud about being on.** Boot logs a warning, `/api/insights` reports it, and `pnpm preflight`
  marks it to look at: "for filming only; turn it off before judges call".

## Consequences

- The video gets clean audio of every leg, the clinic included, with no microphone in the room.
- Callers are not told they are recorded, so this is for the owner's own filming sessions only. It must
  be off whenever anyone else can call. The default, the warnings and the preflight check exist for that.
- Twilio charges a little per recorded minute and for storage until deleted (`--delete`).
