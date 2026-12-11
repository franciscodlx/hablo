/**
 * `pnpm call [--from +525512345678] [--url http://localhost:7310]`: talk to a running Hablo server by
 * typing, as if you were on the phone. It plays Twilio's part (signed webhook, relay socket), so it
 * exercises exactly what a real call does, without spending minutes.
 *
 *   type a line         → you say it (Enter)
 *   /lang es-MX text    → say it with a detected language
 *   /keys 5551234#      → press keypad digits
 *   /interrupt          → barge in on the reply being spoken
 *   /sms mañana 7       → text Hablo's number (a reply to its retry SMS, ADR 0023)
 *   /quit               → hang up
 */
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';

import { SimulatedCall, textHablo } from './lib/twilio-simulator.js';

const { values } = parseArgs({
  // pnpm may forward a literal `--` separator.
  args: process.argv.slice(2).filter((arg) => arg !== '--'),
  options: {
    from: { type: 'string', default: '+525512345678' },
    url: { type: 'string', default: `http://localhost:${process.env['PORT'] ?? '7310'}` },
  },
});

const serverUrl = values.url;
const publicBaseUrl = (process.env['PUBLIC_BASE_URL'] ?? serverUrl).replace(/\/+$/u, '');
const signing = process.env['TWILIO_SIGNATURE'] !== 'off';
const authToken = process.env['TWILIO_AUTH_TOKEN'];
if (signing && (authToken === undefined || authToken === '')) {
  console.error(
    'The server enforces signatures: set TWILIO_AUTH_TOKEN in .env (or TWILIO_SIGNATURE=off locally).',
  );
  process.exit(1);
}

let speaking = '';
const { call, twiml } = await SimulatedCall.dial({
  serverUrl,
  publicBaseUrl,
  ...(signing && authToken !== undefined ? { authToken } : {}),
  from: values.from,
  onToken: (token) => {
    speaking += token;
    process.stdout.write(token);
  },
});

console.log(`☎️  Connected as ${values.from} (call ${call.callSid})`);
console.log(`🤖 ${twiml.greeting}`);

const input = createInterface({
  input: process.stdin,
  output: process.stdout,
  terminal: process.stdin.isTTY,
});
void call.closed.then(() => {
  console.log('\n📞 Call ended', call.ended === null ? '' : JSON.stringify(call.ended));
  process.exit(0);
});

/** Handles one typed line; returns false to hang up. */
async function handle(line: string): Promise<boolean> {
  if (line === '/quit') return false;
  if (line === '/interrupt') {
    call.interrupt(speaking.split(' ').slice(0, 4).join(' '));
    return true;
  }
  if (line.startsWith('/sms ')) {
    const endpoint = {
      serverUrl,
      publicBaseUrl,
      ...(signing && authToken !== undefined ? { authToken } : {}),
    };
    const reply = await textHablo(endpoint, { from: values.from, body: line.slice(5).trim() });
    console.log(`💬 ${reply ?? '(no reply)'}`);
    return true;
  }
  speaking = '';
  process.stdout.write('🤖 ');
  if (line.startsWith('/keys ')) {
    const reply = call.press(line.slice(6).trim());
    if (reply !== undefined) console.log(`\n   ⏱  first token ${(await reply).firstTokenMs ?? '–'} ms`);
    return true;
  }
  const [, lang, text] = /^\/lang\s+(\S+)\s+(.+)$/u.exec(line) ?? [];
  const reply = await call.say(text ?? line, lang);
  console.log(`\n   ⏱  first token ${reply.firstTokenMs ?? '–'} ms`);
  return call.ended === null;
}

process.stdout.write('\n🧑 ');
for await (const raw of input) {
  const line = raw.trim();
  if (line !== '') {
    if (!process.stdin.isTTY) console.log(line);
    if (!(await handle(line))) break;
  }
  process.stdout.write('\n🧑 ');
}

await call.whenEnded(8000);
await call.hangUp();
