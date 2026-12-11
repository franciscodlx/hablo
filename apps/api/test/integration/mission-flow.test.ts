import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';

import { startLocalServer, type LocalServer } from '../../scripts/lib/local-server.js';
import { SimulatedCall } from '../../scripts/lib/twilio-simulator.js';
import {
  type AnswerScenario,
  type TranscriptLine,
} from '../../src/infrastructure/simulation/simulated-phone-network.js';
import { type Mission } from '../../src/domain/mission.js';
import { twilioSignature } from '../../src/shared/twilio-signature.js';
import { instant } from '../support/fakes.js';

let server: LocalServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
});

async function settled(local: LocalServer, timeoutMs = 10_000): Promise<Mission> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const [mission] = await local.container.missions.recent(1);
    if (
      mission !== undefined &&
      !['draft', 'confirmed', 'calling'].includes(mission.status) &&
      local.container.http.desk.activeCalls === 0
    )
      return mission;
    if (Date.now() > deadline) throw new Error(`mission still ${mission?.status ?? 'missing'}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** Ana asks Hablo (in Spanish) to book a check-up at an English-speaking clinic, then hangs up. */
async function intake(local: LocalServer): Promise<void> {
  const { call } = await SimulatedCall.dial({
    serverUrl: local.url,
    authToken: local.authToken,
    from: '+525512345678',
  });
  await call.say(
    'Hola, soy Ana Ruiz. Llama a la clínica Sunrise al +1 415 555 0134 para una cita de chequeo.',
    'es-MX',
  );
  await call.say('Sí', 'es-MX');
  await call.say('No, gracias', 'es-MX');
  await call.closed;
}

async function start(scenario: AnswerScenario = 'human', lines: TranscriptLine[] = []): Promise<LocalServer> {
  server = await startLocalServer({
    wait: instant,
    scenario: () => scenario,
    onLine: (_sid, line) => lines.push(line),
  });
  return server;
}

describe('the outbound mission call (ADR 0009), through the simulated phone network', () => {
  it('Hablo calls the clinic in English, books the slot and records the outcome', async () => {
    const lines: TranscriptLine[] = [];
    const local = await start('human', lines);
    await intake(local);
    const mission = await settled(local);

    expect(mission).toMatchObject({
      status: 'completed',
      requesterName: 'Ana Ruiz',
      targetLanguage: 'en-US',
      attempts: 1,
      outcome: { status: 'achieved', summary: 'Booked Tuesday at 9:00 AM, confirmation SF-4821.' },
    });
    expect(mission.outboundCallSid).toMatch(/^CA/u);
    expect(lines[0]).toEqual({
      speaker: 'callee',
      text: 'Sunrise Family Clinic, this is Maya speaking. How can I help you?',
    });
    expect(lines[1]?.speaker).toBe('hablo');
    expect(lines[1]?.text).toMatch(
      /^Hello, this is Hablo, an AI assistant calling on behalf of Ana Ruiz\. I'm calling to/u,
    );
    expect(lines.at(-1)?.text).toMatch(/goodbye/iu);
  });

  it('hangs up on an answering machine and fails the mission as voicemail', async () => {
    const local = await start('machine');
    await intake(local);
    expect(await settled(local)).toMatchObject({ status: 'failed', failure: 'voicemail' });
  });

  it.each([
    ['busy', 'busy'],
    ['no-answer', 'no-answer'],
  ] as const)('reports %s from the status callback', async (scenario, failure) => {
    const local = await start(scenario);
    await intake(local);
    expect(await settled(local)).toMatchObject({ status: 'failed', failure });
  });

  it('rejects unsigned outbound webhooks, and requires the mission id', async () => {
    const local = await start();
    await request(local.url)
      .post('/twilio/outbound?mission=ms_1')
      .type('form')
      .send({ CallSid: 'CA1' })
      .expect(403);
    const url = `${local.url}/twilio/outbound`;
    await request(local.url)
      .post('/twilio/outbound')
      .set('X-Twilio-Signature', twilioSignature(local.authToken, url, { CallSid: 'CA1' }))
      .type('form')
      .send({ CallSid: 'CA1' })
      .expect(400);
    const statusUrl = `${local.url}/twilio/outbound/status`;
    await request(local.url)
      .post('/twilio/outbound/status')
      .set('X-Twilio-Signature', twilioSignature(local.authToken, statusUrl, { CallStatus: 'busy' }))
      .type('form')
      .send({ CallStatus: 'busy' })
      .expect(204);
  });

  it('answers the demo receptionist number with the clinic', async () => {
    const local = await start();
    const params = { CallSid: 'CArecep', From: '+15550001111' };
    const response = await request(local.url)
      .post('/twilio/receptionist')
      .set('X-Twilio-Signature', twilioSignature(local.authToken, `${local.url}/twilio/receptionist`, params))
      .type('form')
      .send(params)
      .expect(200);
    expect(response.text).toContain('welcomeGreeting="Sunrise Family Clinic, this is Maya speaking.');
    await request(local.url)
      .post('/twilio/receptionist')
      .set(
        'X-Twilio-Signature',
        twilioSignature(local.authToken, `${local.url}/twilio/receptionist`, { From: '+1' }),
      )
      .type('form')
      .send({ From: '+1' })
      .expect(400);
  });
});
