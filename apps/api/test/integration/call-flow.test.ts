import request from 'supertest';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';

import { startLocalServer, type LocalServer } from '../../scripts/lib/local-server.js';
import { SimulatedCall } from '../../scripts/lib/twilio-simulator.js';
import { twilioSignature } from '../../src/shared/twilio-signature.js';
import { instant, ScriptedModel, text } from '../support/fakes.js';

let server: LocalServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
});

async function waitFor(condition: () => Promise<boolean> | boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const start = async (options: Parameters<typeof startLocalServer>[0] = {}): Promise<LocalServer> => {
  server = await startLocalServer({ wait: instant, ...options });
  return server;
};

describe('a full intake call over HTTP + WebSocket (Twilio simulator)', () => {
  it('drafts, confirms and saves the mission, then hangs up (outbound disabled)', async () => {
    const local = await start({ env: { OUTBOUND_MODE: 'off' } });
    const { call, twiml } = await SimulatedCall.dial({
      serverUrl: local.url,
      authToken: local.authToken,
      from: '+525512345678',
    });
    expect(twiml.language).toBe('es-MX');
    expect(twiml.greeting).toMatch(/^Hola, soy Hablo/u);

    const first = await call.say(
      'Llama a Mark al +1 415 555 0134, mi calentador no sirve y puedo el martes',
      'es-MX',
    );
    expect(first.text).toBe('Entendido. Llamo a Mark por ti. ¿Hago la llamada?');
    expect(first.language).toBe('es-MX');
    expect((await call.say('Sí', 'es-MX')).text).toMatch(/^Listo/u);
    expect((await local.container.missions.recent(1))[0]).toMatchObject({
      callSid: call.callSid,
      targetName: 'Mark',
      targetPhone: '+14155550134',
      requesterPhone: '+525512345678',
      requesterLanguage: 'es-MX',
      status: 'confirmed',
    });
    expect((await call.say('No, gracias', 'es-MX')).text).toBe('¡Hasta luego!');
    expect(await call.whenEnded()).toEqual({ reason: 'completed' });
    await call.closed;

    await waitFor(async () => (await local.container.missions.recent(1))[0]?.status === 'failed');
    expect((await local.container.missions.recent(1))[0]?.failure).toBe(
      'blocked: outbound calls are disabled',
    );
    const stats = await request(local.url).get('/api/stats');
    expect(stats.body.latency.turns).toBe(3);
  });

  it('accepts a phone number typed on the keypad', async () => {
    const local = await start();
    const { call } = await SimulatedCall.dial({
      serverUrl: local.url,
      authToken: local.authToken,
      from: '+14155550000',
    });
    const reply = call.press('5551234#');
    expect(reply).toBeDefined();
    expect((await reply)?.text).toMatch(/country code/u);
    await call.hangUp();
  });

  it('cuts the transcript where the caller barged in', async () => {
    const model = new ScriptedModel([
      [text('Your appointment is on Tuesday '), 'wait', text('at four.')],
      [text('Okay, Wednesday then.')],
    ]);
    const local = await start({ model });
    const { call } = await SimulatedCall.dial({
      serverUrl: local.url,
      authToken: local.authToken,
      from: '+14155550000',
    });
    void call.say('When is it?');
    await new Promise((resolve) => setTimeout(resolve, 50));
    call.interrupt('Your appointment is');
    const reply = await call.say('Actually, make it Wednesday');
    expect(reply.text).toBe('Okay, Wednesday then.');
    expect(model.requests[1]?.messages.slice(-2)).toEqual([
      {
        role: 'assistant',
        text: 'Your appointment is [caller interrupted here]',
        toolCalls: [],
        interrupted: true,
      },
      { role: 'user', text: 'Actually, make it Wednesday' },
    ]);
    await call.hangUp();
  });
});

describe('Twilio security (ADR 0006)', () => {
  it('rejects unsigned or tampered voice webhooks', async () => {
    const local = await start();
    await request(local.url)
      .post('/twilio/voice')
      .type('form')
      .send({ CallSid: 'CA1', From: '+1' })
      .expect(403);
    await request(local.url)
      .post('/twilio/voice')
      .set(
        'X-Twilio-Signature',
        twilioSignature(local.authToken, `${local.url}/twilio/voice`, { CallSid: 'CA1', From: '+1' }),
      )
      .type('form')
      .send({ CallSid: 'CA1', From: '+2' })
      .expect(403);
  });

  it('requires CallSid on a signed webhook', async () => {
    const local = await start();
    await request(local.url)
      .post('/twilio/voice')
      .set(
        'X-Twilio-Signature',
        twilioSignature(local.authToken, `${local.url}/twilio/voice`, { From: '+1' }),
      )
      .type('form')
      .send({ From: '+1' })
      .expect(400);
  });

  it('rejects relay handshakes without a valid signature, and unknown paths', async () => {
    const local = await start();
    const statusOf = (path: string, headers: Record<string, string> = {}) =>
      new Promise<number>((resolve) => {
        const socket = new WebSocket(`${local.url.replace('http', 'ws')}${path}`, { headers });
        socket.on('unexpected-response', (_req, res) => {
          resolve(res.statusCode ?? 0);
        });
        socket.on('open', () => {
          socket.close();
          resolve(101);
        });
        socket.on('error', () => undefined);
      });
    expect(await statusOf('/relay')).toBe(403);
    expect(await statusOf('/relay', { 'X-Twilio-Signature': 'forged' })).toBe(403);
    expect(await statusOf('/other')).toBe(404);
  });

  it('closes a signed relay session whose ticket was not issued for that call', async () => {
    const local = await start();
    const relay = `${local.url.replace('http', 'ws')}/relay`;
    const socket = new WebSocket(relay, {
      headers: { 'X-Twilio-Signature': twilioSignature(local.authToken, relay) },
    });
    await new Promise((resolve) => socket.once('open', resolve));
    const closed = new Promise<number>((resolve) =>
      socket.once('close', (code) => {
        resolve(code);
      }),
    );
    socket.send(
      JSON.stringify({
        type: 'setup',
        sessionId: 'VX1',
        callSid: 'CA1',
        from: '+1',
        customParameters: { ticket: 'guess' },
      }),
    );
    expect(await closed).toBe(1008);
  });

  it('logs the end of the relay session and hangs up', async () => {
    const local = await start();
    const params = { CallSid: 'CA1', SessionStatus: 'completed', HandoffData: '{"reason":"completed"}' };
    const response = await request(local.url)
      .post('/twilio/voice/ended')
      .set('X-Twilio-Signature', twilioSignature(local.authToken, `${local.url}/twilio/voice/ended`, params))
      .type('form')
      .send(params)
      .expect(200);
    expect(response.text).toContain('<Hangup/>');
  });
});

describe('capacity', () => {
  it('turns callers away politely when every line is busy', async () => {
    const local = await start({ env: { MAX_CONCURRENT_CALLS: '1' } });
    const { call } = await SimulatedCall.dial({
      serverUrl: local.url,
      authToken: local.authToken,
      from: '+14155550000',
    });
    await expect(
      SimulatedCall.dial({ serverUrl: local.url, authToken: local.authToken, from: '+525500000000' }),
    ).rejects.toThrow(/Hablo está atendiendo otras llamadas/u);
    await call.hangUp();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const health = await request(local.url).get('/healthz').expect(200);
    expect(health.body).toEqual({ status: 'ok', activeCalls: 0 });
  });
});

describe('draining before a deploy (ADR 0016)', () => {
  it('keeps the call in progress, turns new callers away and reports 503 until it ends', async () => {
    const local = await start();
    const { call } = await SimulatedCall.dial({
      serverUrl: local.url,
      authToken: local.authToken,
      from: '+14155550000',
    });
    local.container.http.desk.startDraining();
    const draining = await request(local.url).get('/healthz').expect(503);
    expect(draining.body).toEqual({ status: 'draining', activeCalls: 1 });
    await expect(
      SimulatedCall.dial({ serverUrl: local.url, authToken: local.authToken, from: '+525500000000' }),
    ).rejects.toThrow(/Hablo está atendiendo otras llamadas/u);
    await call.hangUp();
  });
});
