/**
 * Downloads the call recordings made with RECORD_CALLS=true (ADR 0027), for editing the demo video.
 *
 *   pnpm recordings:fetch                       # recordings of the last 2 hours → ./recordings
 *   pnpm recordings:fetch --hours=6 --out=/tmp/x
 *   pnpm recordings:fetch --delete              # also delete them from Twilio once downloaded
 *
 * Each recording is a two-channel WAV (channel 1: the party that placed the call; channel 2: the party
 * that answered). `index.json` lists them in order with each call's start time, direction and masked
 * numbers, so the audio can be lined up with a screen recording. No secret is printed.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const arg = (name: string): string | undefined =>
  process.argv.find((value) => value.startsWith(`--${name}=`))?.slice(name.length + 3);
const hours = Number(arg('hours') ?? '2');
const out = resolve(arg('out') ?? 'recordings');
const remove = process.argv.includes('--delete');

const sid = process.env['TWILIO_ACCOUNT_SID'] ?? '';
const token = process.env['TWILIO_AUTH_TOKEN'] ?? '';
if (sid === '' || token === '') {
  console.error('Set TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN in .env first.');
  process.exit(1);
}
if (!Number.isFinite(hours) || hours <= 0) {
  console.error('--hours must be a positive number.');
  process.exit(1);
}
const auth = `Basic ${Buffer.from(`${sid}:${token}`).toString('base64')}`;
const api = `https://api.twilio.com/2010-04-01/Accounts/${sid}`;

interface Recording {
  readonly sid: string;
  readonly call_sid: string;
  readonly start_time: string;
  readonly duration: string | null;
  readonly channels: number;
  readonly status: string;
}
interface Call {
  readonly from: string;
  readonly to: string;
  readonly direction: string;
  readonly start_time: string | null;
}

async function get(url: string): Promise<Response> {
  const response = await fetch(url, {
    headers: { authorization: auth },
    signal: AbortSignal.timeout(60_000),
  });
  if (!response.ok) throw new Error(`Twilio ${String(response.status)} for ${url.replace(api, '')}`);
  return response;
}

const mask = (phone: string): string =>
  phone.startsWith('+') ? `${phone.slice(0, 3)}…${phone.slice(-4)}` : phone.replace(/-[a-f0-9]{12}$/u, '-…');

const since = new Date(Date.now() - hours * 3_600_000);
const day = since.toISOString().slice(0, 10);
const listed = (await (await get(`${api}/Recordings.json?PageSize=200&DateCreated%3E=${day}`)).json()) as {
  recordings: Recording[];
};
const recordings = listed.recordings
  .filter(
    (recording) => recording.status === 'completed' && Date.parse(recording.start_time) >= since.getTime(),
  )
  .sort((a, b) => Date.parse(a.start_time) - Date.parse(b.start_time));

if (recordings.length === 0) {
  console.log(`No finished recordings in the last ${String(hours)} h. Is RECORD_CALLS=true on the server?`);
  process.exit(0);
}

mkdirSync(out, { recursive: true });
const index = [];
for (const recording of recordings) {
  const call = (await (await get(`${api}/Calls/${recording.call_sid}.json`)).json()) as Call;
  const at = new Date(recording.start_time);
  const stamp = at.toISOString().slice(11, 19).replaceAll(':', '');
  const file = `${stamp}-${recording.sid}.wav`;
  const audio = Buffer.from(await (await get(`${api}/Recordings/${recording.sid}.wav`)).arrayBuffer());
  writeFileSync(join(out, file), audio);
  const entry = {
    file,
    recordingStart: recording.start_time,
    callStart: call.start_time,
    seconds: Number(recording.duration ?? 0),
    channels: recording.channels,
    direction: call.direction,
    from: mask(call.from),
    to: mask(call.to),
    callSid: recording.call_sid,
  };
  index.push(entry);
  console.log(`✓ ${file}  ${String(entry.seconds)} s  ${entry.direction}  ${entry.from} → ${entry.to}`);
  if (remove) {
    const deleted = await fetch(`${api}/Recordings/${recording.sid}.json`, {
      method: 'DELETE',
      headers: { authorization: auth },
      signal: AbortSignal.timeout(15_000),
    });
    if (!deleted.ok) console.warn(`  ! not deleted from Twilio (HTTP ${String(deleted.status)})`);
  }
}
writeFileSync(join(out, 'index.json'), `${JSON.stringify(index, null, 2)}\n`);
console.log(`${String(index.length)} recordings → ${out}${remove ? ' (deleted from Twilio)' : ''}`);
