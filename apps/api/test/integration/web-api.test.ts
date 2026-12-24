import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';

import { startLocalServer, type LocalServer } from '../../scripts/lib/local-server.js';
import { type LiveEvent } from '../../src/application/live.js';
import { type Messenger } from '../../src/application/ports.js';
import { FakeCaller, instant } from '../support/fakes.js';

class FakeSms implements Messenger {
  readonly sent: string[] = [];
  sendSms(message: { readonly to: string; readonly body: string }): Promise<void> {
    this.sent.push(message.to);
    return Promise.resolve();
  }
}

let server: LocalServer | null = null;
const streams: AbortController[] = [];
afterEach(async () => {
  for (const stream of streams.splice(0)) stream.abort();
  await server?.close();
  server = null;
});

/** Collects the live events of a conversation over SSE, like the web page does. */
function watch(url: string): {
  events: LiveEvent[];
  until: (test: (events: LiveEvent[]) => boolean) => Promise<void>;
} {
  const events: LiveEvent[] = [];
  const controller = new AbortController();
  streams.push(controller);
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
  const until = async (test: (events: LiveEvent[]) => boolean, timeoutMs = 15_000): Promise<void> => {
    const deadline = Date.now() + timeoutMs;
    while (!test(events)) {
      if (Date.now() > deadline)
        throw new Error(`timed out; last events: ${JSON.stringify(events.slice(-3))}`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  return { events, until };
}

const lines = (events: LiveEvent[], leg?: string) =>
  events.flatMap((event) =>
    event.type === 'line' && (leg === undefined || event.leg === leg) ? [event] : [],
  );

describe('web API (ADR 0014, 0015)', () => {
  it('describes what this server can do', async () => {
    server = await startLocalServer({ wait: instant });
    const config = await request(server.url).get('/api/config').expect(200);
    expect(config.body).toEqual({
      phoneNumber: null,
      languages: ['en-US', 'es-MX', 'pt-BR', 'fr-FR'],
      textCalls: true,
      voice: false,
      callMe: false,
    });
    await request(server.url).post('/api/voice-token').expect(404);
    await request(server.url).post('/api/call-me').send({}).expect(404);
  });

  // In demo mode (ADR 0025) the same call by typing stays on the simulated network: Twilio places nothing.
  const DEMO_ENV = {
    OUTBOUND_MODE: 'demo',
    RECORD_CALLS: 'true',
    TWILIO_ACCOUNT_SID: `AC${'0'.repeat(32)}`,
    TWILIO_PHONE_NUMBER: '+19789515418',
    DEMO_RECEPTIONIST_NUMBER: '+19784044487',
  };
  it.each([
    ['simulated', {}],
    ['demo', DEMO_ENV],
  ])(
    'a text call from the browser (%s mode) runs the whole mission, and the browser answers its consult and callback',
    async (_mode, env) => {
      const twilio = new FakeCaller();
      const texts = new FakeSms();
      const recorded: string[] = [];
      server = await startLocalServer({
        wait: instant,
        holdMs: 10_000,
        env,
        twilioCaller: twilio,
        twilioMessenger: texts,
        recorder: { start: (callSid) => Promise.resolve(void recorded.push(callSid)) },
      });
      const local = server;
      expect((await request(local.url).get('/api/config').expect(200)).body).toMatchObject({
        textCalls: true,
      });
      const started = await request(local.url)
        .post('/api/text-calls')
        .send({ language: 'es-MX' })
        .expect(201);
      const { clientId, callSid, conversationId, liveKey } = started.body as {
        clientId: string;
        callSid: string;
        conversationId: string;
        liveKey: string;
      };
      expect(conversationId).toBe(callSid);

      const live = watch(`${local.url}/api/live/${conversationId}/events?key=${liveKey}`);
      const say = (line: string, text: string) =>
        request(local.url).post(`/api/text-calls/${clientId}/lines/${line}/say`).send({ text }).expect(202);

      await say(
        callSid,
        'Hola, soy Ana Ruiz. Llama a la clínica Sunrise al +1 415 555 0134 para una cita de chequeo.',
      );
      await live.until((events) =>
        lines(events, 'intake').some((line) => line.text.includes('¿Hago la llamada?')),
      );
      await say(callSid, 'Sí');
      await live.until((events) => lines(events, 'intake').some((line) => line.text.startsWith('Listo')));
      await say(callSid, 'No, gracias');

      // The clinic call runs on its own; the consult rings the browser client.
      await live.until((events) =>
        events.some((event) => event.type === 'call' && event.leg === 'consult' && event.state === 'started'),
      );
      const consult = live.events.find((event) => event.type === 'call' && event.leg === 'consult');
      if (consult?.type !== 'call') throw new Error('no consult');
      await live.until((events) =>
        lines(events, 'consult').some((line) => line.text.includes('fecha de nacimiento')),
      );
      await say(consult.callSid, 'Nací el 1 de febrero de 1960.');

      await live.until((events) =>
        events.some(
          (event) => event.type === 'call' && event.leg === 'callback' && event.state === 'started',
        ),
      );
      const callback = live.events.find((event) => event.type === 'call' && event.leg === 'callback');
      if (callback?.type !== 'call') throw new Error('no callback');
      await live.until((events) =>
        lines(events, 'callback').some((line) => line.text.includes('¿Tienes alguna pregunta?')),
      );
      await say(callback.callSid, 'No, muchas gracias. Adiós.');

      await live.until((events) =>
        events.some(
          (event) =>
            event.type === 'mission' && event.mission.status === 'completed' && event.mission.notified,
        ),
      );
      const mission = [...live.events].reverse().find((event) => event.type === 'mission');
      expect(mission?.type === 'mission' && mission.mission).toMatchObject({
        status: 'completed',
        targetPhone: '+14•••••0134',
        outcome: { status: 'achieved' },
        consults: [{ status: 'answered' }],
      });
      expect(JSON.stringify(live.events)).not.toContain('+525512345678');
      expect(live.events.some((event) => event.type === 'sms')).toBe(false); // a web client gets no SMS
      expect(lines(live.events, 'mission').map((line) => line.text)).toContain('1');
      expect(twilio.calls).toEqual([]);
      expect(texts.sent).toEqual([]);
      expect(recorded).toEqual([]); // typed calls never reach Twilio, so nothing to record
    },
  );

  it('protects the live view and the lines', async () => {
    server = await startLocalServer({ wait: instant });
    const started = await request(server.url).post('/api/text-calls').send({ language: 'en-US' }).expect(201);
    const { clientId, callSid } = started.body as Record<string, string>;
    await request(server.url).get(`/api/live/${callSid}/events?key=guess`).expect(403);
    // Calling again as the same client needs that conversation's key (ADR 0022).
    await request(server.url)
      .post('/api/text-calls')
      .send({ language: 'en-US', continueFrom: { conversationId: callSid, key: 'guess' } })
      .expect(403);
    const liveKey = (started.body as Record<string, string>)['liveKey'] ?? '';
    const again = await request(server.url)
      .post('/api/text-calls')
      .send({ language: 'en-US', continueFrom: { conversationId: callSid, key: liveKey } })
      .expect(201);
    expect((again.body as Record<string, string>)['clientId']).toBe(clientId);
    await request(server.url).get('/api/live/latest?presenter=nope').expect(403);
    await request(server.url)
      .post(`/api/text-calls/someone-else/lines/${callSid}/say`)
      .send({ text: 'hi' })
      .expect(404);
    await request(server.url)
      .post(`/api/text-calls/${clientId}/lines/${callSid}/say`)
      .send({ text: '' })
      .expect(400);
    await request(server.url)
      .post(`/api/text-calls/${clientId}/lines/${callSid}/press`)
      .send({ digits: 'x' })
      .expect(400);
    await request(server.url)
      .post(`/api/text-calls/${clientId}/lines/${callSid}/press`)
      .send({ digits: '1#' })
      .expect(202);
    await request(server.url).post(`/api/text-calls/${clientId}/lines/${callSid}/hangup`).expect(202);
    await request(server.url).post('/api/text-calls').send({ language: 'de-DE' }).expect(400);
  });

  it('rate limits new text calls per IP', async () => {
    server = await startLocalServer({ wait: instant });
    for (let i = 0; i < 5; i += 1) await request(server.url).post('/api/text-calls').send({}).expect(201);
    await request(server.url).post('/api/text-calls').send({}).expect(429);
  });

  it('lets the presenter watch the latest conversation', async () => {
    server = await startLocalServer({ wait: instant, env: { PRESENTER_KEY: 'presenter-key-1234567' } });
    const started = await request(server.url).post('/api/text-calls').send({}).expect(201);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const latest = await request(server.url)
      .get('/api/live/latest?presenter=presenter-key-1234567')
      .expect(200);
    expect(latest.body).toEqual({ conversationId: started.body.callSid, liveKey: started.body.liveKey });
    await request(server.url).get('/api/insights?presenter=nope').expect(403);
    const insights = await request(server.url)
      .get('/api/insights?presenter=presenter-key-1234567')
      .expect(200);
    expect(insights.body).toMatchObject({
      missions: { missions: 0, successRate: null },
      calls: { interruptions: 0 },
    });
  });
});
