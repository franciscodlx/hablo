/**
 * Smoke test of a running Hablo (ADR 0016): production, the hardened container or a local server.
 *
 *   SMOKE_URL=https://hablo.franciscodlx.dev pnpm smoke             # read-only checks, places no call
 *   SMOKE_URL=http://127.0.0.1:7318 pnpm smoke --mission           # plus a whole text-call mission
 *
 * `--mission` drives a browser text call end to end (intake, clinic, consult, callback) over the public
 * API and the live feed. It expects the rule brain's wording: use it against the container or a server
 * without MUSE_API_KEY. Nothing here places a real phone call.
 */
import WebSocket from 'ws';

const base = (process.env['SMOKE_URL'] ?? 'http://127.0.0.1:7310').replace(/\/+$/u, '');
const runMission = process.argv.includes('--mission');
let failures = 0;

function check(name: string, ok: boolean, detail = ''): void {
  if (!ok) failures += 1;
  console.log(`${ok ? '✓' : '✗'} ${name}${detail === '' ? '' : ` — ${detail}`}`);
}

async function json(path: string, init?: RequestInit): Promise<{ status: number; body: unknown }> {
  const response = await fetch(`${base}${path}`, init);
  const text = await response.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    // not JSON
  }
  return { status: response.status, body };
}

function relayRejectsUnsigned(): Promise<number> {
  return new Promise((resolve) => {
    const socket = new WebSocket(`${base.replace(/^http/u, 'ws')}/relay`);
    socket.on('unexpected-response', (_req, res) => {
      resolve(res.statusCode ?? 0);
      socket.terminate();
    });
    socket.on('open', () => {
      resolve(101);
      socket.close();
    });
    socket.on('error', () => {
      resolve(-1);
    });
  });
}

async function basics(): Promise<{ textCalls: boolean }> {
  const health = await json('/healthz');
  check('health', health.status === 200, JSON.stringify(health.body));

  const page = await fetch(`${base}/`);
  const html = await page.text();
  check('web app', page.status === 200 && html.includes('<div id="root">'));
  const csp = page.headers.get('content-security-policy') ?? '';
  check(
    'content security policy',
    csp.includes("default-src 'self'") && csp.includes("frame-ancestors 'none'"),
  );
  check('nosniff', page.headers.get('x-content-type-options') === 'nosniff');
  check('no x-powered-by', page.headers.get('x-powered-by') === null);

  const config = await json('/api/config');
  const features = config.body as { textCalls?: boolean; voice?: boolean; callMe?: boolean };
  check(
    'config',
    config.status === 200,
    `text calls ${String(features.textCalls)}, browser voice ${String(features.voice)}, call me ${String(features.callMe)}`,
  );

  const unsigned = await fetch(`${base}/twilio/voice`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'CallSid=CAsmoke&From=%2B15550000000',
  });
  check('unsigned Twilio webhook refused', unsigned.status === 403, `HTTP ${unsigned.status}`);
  const relay = await relayRejectsUnsigned();
  check('unsigned relay handshake refused', relay === 403, `HTTP ${relay}`);
  const live = await json('/api/live/CAsmoke/events?key=guess');
  check('live view needs its key', live.status === 403, `HTTP ${live.status}`);
  return { textCalls: features.textCalls === true };
}

interface LiveEvent {
  readonly type: string;
  readonly leg?: string;
  readonly state?: string;
  readonly callSid?: string;
  readonly text?: string;
  readonly mission?: { readonly status: string; readonly notified: boolean };
}

/** Follows a conversation's live feed like the web page does. */
function follow(url: string): {
  events: LiveEvent[];
  until: (test: (events: LiveEvent[]) => boolean, what: string) => Promise<void>;
  stop: () => void;
} {
  const events: LiveEvent[] = [];
  const controller = new AbortController();
  void (async () => {
    const response = await fetch(url, { signal: controller.signal });
    if (response.body === null) return;
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      buffer += decoder.decode(value, { stream: true });
      let end = buffer.indexOf('\n\n');
      while (end >= 0) {
        const data = /^data: (.*)$/mu.exec(buffer.slice(0, end))?.[1];
        buffer = buffer.slice(end + 2);
        if (data !== undefined && data !== '{}') events.push(JSON.parse(data) as LiveEvent);
        end = buffer.indexOf('\n\n');
      }
    }
  })().catch(() => undefined);
  const until = async (test: (events: LiveEvent[]) => boolean, what: string): Promise<void> => {
    const deadline = Date.now() + 60_000;
    while (!test(events)) {
      if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };
  return {
    events,
    until,
    stop: () => {
      controller.abort();
    },
  };
}

const said = (events: LiveEvent[], leg: string, fragment: string): boolean =>
  events.some(
    (event) => event.type === 'line' && event.leg === leg && event.text?.includes(fragment) === true,
  );
const started = (events: LiveEvent[], leg: string): LiveEvent | undefined =>
  events.find((event) => event.type === 'call' && event.leg === leg && event.state === 'started');

async function mission(): Promise<void> {
  const start = await json('/api/text-calls', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ language: 'es-MX' }),
  });
  if (start.status !== 201) {
    check('text call started', false, `HTTP ${start.status}`);
    return;
  }
  const { clientId, callSid, liveKey } = start.body as Record<string, string>;
  const live = follow(`${base}/api/live/${callSid}/events?key=${liveKey}`);
  const say = async (line: string | undefined, text: string): Promise<void> => {
    await fetch(`${base}/api/text-calls/${clientId}/lines/${line ?? ''}/say`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    });
  };
  try {
    await say(
      callSid,
      'Hola, soy Ana Ruiz. Llama a la clínica Sunrise al +1 415 555 0134 para una cita de chequeo.',
    );
    await live.until((e) => said(e, 'intake', '¿Hago la llamada?'), 'the confirmation question');
    await say(callSid, 'Sí');
    await live.until((e) => said(e, 'intake', 'Listo'), 'the mission to be confirmed');
    await say(callSid, 'No, gracias');
    await live.until((e) => started(e, 'consult') !== undefined, 'the consult call');
    await live.until((e) => said(e, 'consult', 'fecha de nacimiento'), 'the consult question');
    await say(started(live.events, 'consult')?.callSid, 'Nací el 1 de febrero de 1960.');
    await live.until((e) => started(e, 'callback') !== undefined, 'the result callback');
    await live.until((e) => said(e, 'callback', '¿Tienes alguna pregunta?'), 'the callback report');
    await say(started(live.events, 'callback')?.callSid, 'No, muchas gracias. Adiós.');
    await live.until(
      (e) => e.some((event) => event.mission?.status === 'completed' && event.mission.notified),
      'the mission to complete',
    );
    check('text-call mission: intake → clinic → consult → callback', true);
  } catch (error) {
    check('text-call mission', false, error instanceof Error ? error.message : String(error));
  } finally {
    live.stop();
  }
}

console.log(`Smoke test of ${base}`);
const { textCalls } = await basics();
if (runMission) {
  if (textCalls) await mission();
  else check('text-call mission', false, 'text calls are not enabled on this server');
}
console.log(failures === 0 ? 'All good.' : `${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
