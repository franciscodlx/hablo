import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';

import { startLocalServer, type LocalServer } from '../../scripts/lib/local-server.js';
import { SimulatedCall, textHablo } from '../../scripts/lib/twilio-simulator.js';
import { type OutboundLeg, type PlaceCallRequest } from '../../src/application/ports.js';
import { DEMO_CLINIC } from '../../src/application/receptionist.js';
import { welcomeBack } from '../../src/domain/phrases.js';
import { type Mission } from '../../src/domain/mission.js';
import {
  type AnswerScenario,
  type SimulatedSms,
  type TranscriptLine,
} from '../../src/infrastructure/simulation/simulated-phone-network.js';
import { twilioSignature } from '../../src/shared/twilio-signature.js';
import { FakeCaller, instant } from '../support/fakes.js';

type Line = TranscriptLine & { readonly leg: OutboundLeg };

let server: LocalServer | null = null;
afterEach(async () => {
  await server?.close();
  server = null;
});

const activeCalls = (local: LocalServer): number => local.container.http.desk.activeCalls;

/** Waits until the mission is over, the caller was told, and every line is free. */
async function settled(local: LocalServer, timeoutMs = 15_000): Promise<Mission> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const [mission] = await local.container.missions.recent(1);
    const over = mission !== undefined && ['completed', 'failed', 'cancelled'].includes(mission.status);
    if (over && mission.notifiedAt !== null && local.container.http.desk.activeCalls === 0) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      // Read through a function: the count can change during the await (TypeScript would narrow it).
      if (activeCalls(local) === 0) return (await local.container.missions.recent(1))[0]!;
    }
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

interface Harness {
  readonly local: LocalServer;
  readonly lines: Line[];
  readonly sms: SimulatedSms[];
}

async function start(
  /** Absent: the server's own (the clinic answers, except its busy line on the first try). */
  scenario?: (request: PlaceCallRequest) => AnswerScenario,
  env: NodeJS.ProcessEnv = {},
): Promise<Harness> {
  const lines: Line[] = [];
  const sms: SimulatedSms[] = [];
  server = await startLocalServer({
    env,
    wait: instant,
    ...(scenario === undefined ? {} : { scenario }),
    holdMs: 5000,
    onLine: (placed, line) => lines.push({ ...line, leg: placed.leg as OutboundLeg }),
    onSms: (message) => sms.push(message),
  });
  return { local: server, lines, sms };
}

const of = (lines: readonly Line[], leg: OutboundLeg): Line[] => lines.filter((line) => line.leg === leg);

describe('a whole mission through the simulated phone network', () => {
  it('menu → booking → live consult with Ana → outcome → SMS and callback in Spanish', async () => {
    const { local, lines, sms } = await start();
    await intake(local);
    const mission = await settled(local);

    expect(mission).toMatchObject({
      status: 'completed',
      requesterName: 'Ana Ruiz',
      attempts: 1,
      outcome: {
        status: 'achieved',
        summary: 'Booked Tuesday at 9:00 AM, confirmation SF-4821.',
        callerSummary: 'Quedó tu cita el martes a las 9:00 AM, confirmación SF-4821.',
        details: ['Tuesday at 9:00 AM', 'SF-4821'],
      },
      consults: [{ question: "What is the patient's date of birth?", status: 'answered' }],
    });
    expect(mission.notifiedAt).not.toBeNull();

    // The phone menu: Hablo presses 1 and says nothing to the recording (ADR 0013).
    const clinic = of(lines, 'mission');
    expect(clinic.slice(0, 3)).toEqual([
      { leg: 'mission', speaker: 'callee', text: DEMO_CLINIC.greeting },
      { leg: 'mission', speaker: 'hablo', text: '(presses 1)' },
      { leg: 'mission', speaker: 'callee', text: DEMO_CLINIC.maya },
    ]);
    expect(clinic[3]?.text).toMatch(
      /^Hello, this is Hablo, an AI assistant calling on behalf of Ana Ruiz\. /u,
    );
    expect(clinic.map((line) => line.text)).toContain(
      'Thank you for waiting. The date of birth is February 1, 1960.',
    );

    // The live consult, in Spanish, while the clinic holds (ADR 0011).
    // Hablo speaks first, the moment Ana picks up (ADR 0026), then asks once she answers.
    const consult = of(lines, 'consult');
    expect(consult[0]).toMatchObject({ speaker: 'hablo' });
    expect(consult[0]?.text).toMatch(
      /^Hola Ana Ruiz, soy Hablo\. Estoy en la llamada con .+ necesitan un dato tuyo\.$/u,
    );
    expect(consult.map((line) => line.text)).toContain('¿Cuál es tu fecha de nacimiento?');
    expect(consult.map((line) => line.text)).toContain('Nací el 1 de febrero de 1960.');

    // The result: SMS and callback in Spanish (ADR 0012).
    expect(sms).toEqual([
      {
        to: '+525512345678',
        from: '+15550001111',
        body: 'Hablo: tu llamada a la clínica Sunrise. Quedó tu cita el martes a las 9:00 AM, confirmación SF-4821. (Tuesday at 9:00 AM · SF-4821)',
      },
    ]);
    const callback = of(lines, 'callback');
    expect(callback[0]).toMatchObject({
      speaker: 'hablo',
      text: 'Hola Ana Ruiz, soy Hablo, te llamo con el resultado de tu llamada a la clínica Sunrise.',
    });
    expect(callback.some((line) => line.speaker === 'hablo' && line.text.startsWith('Quedó tu cita'))).toBe(
      true,
    );
  });

  it('carries on when Ana cannot be reached for the consult', async () => {
    const { local, lines } = await start((placed) => (placed.leg === 'consult' ? 'no-answer' : 'human'));
    await intake(local);
    const mission = await settled(local);
    expect(mission.consults).toMatchObject([{ status: 'unreachable', answer: null }]);
    expect(of(lines, 'consult')).toEqual([]);
    expect(mission).toMatchObject({
      status: 'completed',
      outcome: {
        status: 'needs_caller',
        callerSummary: 'La clínica necesita tu fecha de nacimiento para confirmar la cita.',
      },
    });
    expect(of(lines, 'mission').map((line) => line.text)).toContainEqual(
      expect.stringMatching(/^I'm sorry, I couldn't reach Ana Ruiz\. I'll ask them to call you back\./u),
    );
  });

  it('hangs up on an answering machine, then tells Ana by SMS and callback', async () => {
    const { local, sms, lines } = await start((placed) => (placed.leg === 'mission' ? 'machine' : 'human'), {
      RETRY_MAX_ATTEMPTS: '1',
    });
    await intake(local);
    expect(await settled(local)).toMatchObject({ status: 'failed', failure: 'voicemail' });
    expect(sms[0]?.body).toBe(
      'Hablo: no pude completar tu llamada a la clínica Sunrise: entró el buzón de voz. Llámame de nuevo para reintentar.',
    );
    expect(
      of(lines, 'callback')
        .map((line) => line.text)
        .join(' '),
    ).toMatch(/Lo siento, no pude completarla: entró el buzón de voz\./u);
  });

  it.each([
    ['busy', 'busy'],
    ['no-answer', 'no-answer'],
  ] as const)('reports %s from the status callback', async (scenario, failure) => {
    const { local } = await start((placed) => (placed.leg === 'mission' ? scenario : 'human'), {
      RETRY_MAX_ATTEMPTS: '1',
    });
    await intake(local);
    expect(await settled(local)).toMatchObject({ status: 'failed', failure });
  });

  it('finds the clinic busy, tries again and gets through (ADR 0021)', async () => {
    const { local, sms, lines } = await start(undefined, {
      RETRY_BUSY_SECONDS: '1',
      RETRY_POLL_SECONDS: '1',
    });
    const { call } = await SimulatedCall.dial({
      serverUrl: local.url,
      authToken: local.authToken,
      from: '+525512345678',
    });
    await call.say(
      `Hola, soy Ana Ruiz. Llama a la clínica Sunrise al ${DEMO_CLINIC.busyLine} para una cita.`,
      'es-MX',
    );
    await call.say('Sí', 'es-MX');
    await call.say('No, gracias', 'es-MX');
    await call.closed;

    const mission = await settled(local, 20_000);
    expect(mission).toMatchObject({ status: 'completed', attempts: 2, outcome: { status: 'achieved' } });
    expect(sms[0]?.body).toMatch(
      /^Hablo: todavía no pude hablar con la clínica Sunrise \(la línea estaba ocupada\)\. Lo vuelvo a intentar el /u,
    );
    expect(sms).toHaveLength(2);
    expect(of(lines, 'mission').some((line) => line.text.includes('an AI assistant'))).toBe(true);
  }, 30_000);

  it('a verified caller calls back and moves the pending call to tomorrow (ADR 0022)', async () => {
    const { local, sms } = await start(undefined, { RETRY_BUSY_SECONDS: '600' });
    const first = await SimulatedCall.dial({
      serverUrl: local.url,
      authToken: local.authToken,
      from: '+525512345678',
    });
    await first.call.say(
      `Hola, soy Ana Ruiz. Llama a la clínica Sunrise al ${DEMO_CLINIC.busyLine} para una cita.`,
      'es-MX',
    );
    await first.call.say('Sí', 'es-MX');
    await first.call.say('No, gracias', 'es-MX');
    await first.call.closed;
    const deadline = Date.now() + 10_000;
    while ((await local.container.missions.recent(1))[0]?.status !== 'scheduled') {
      if (Date.now() > deadline) throw new Error('mission never scheduled');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }

    const again = await SimulatedCall.dial({
      serverUrl: local.url,
      authToken: local.authToken,
      from: '+525512345678',
      params: { StirVerstat: 'TN-Validation-Passed-A' },
    });
    expect(again.twiml.greeting).toContain('Sigue pendiente tu llamada a la clínica Sunrise');
    const reply = await again.call.say('Mejor mañana a las 9, por favor.', 'es-MX');
    expect(reply.text).toMatch(/^Listo, les llamo el /u);
    await again.call.hangUp();

    const [mission] = await local.container.missions.recent(1);
    expect(mission).toMatchObject({ status: 'scheduled', failure: 'requested', attempts: 1 });
    // 9:00 tomorrow where the clinic is (San Francisco).
    const local9 = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour: 'numeric',
      hourCycle: 'h23',
    }).format(new Date(mission!.nextAttemptAt!));
    expect(local9).toBe('09');
    expect(sms).toHaveLength(1); // the busy notice; a time the caller chose needs no text
  });

  it('a reply to the retry SMS moves the call (ADR 0023)', async () => {
    const { local, sms } = await start(undefined, { RETRY_BUSY_SECONDS: '600' });
    const { call } = await SimulatedCall.dial({
      serverUrl: local.url,
      authToken: local.authToken,
      from: '+525512345678',
    });
    await call.say(
      `Hola, soy Ana Ruiz. Llama a la clínica Sunrise al ${DEMO_CLINIC.busyLine} para una cita.`,
      'es-MX',
    );
    await call.say('Sí', 'es-MX');
    await call.say('No, gracias', 'es-MX');
    await call.closed;
    const deadline = Date.now() + 10_000;
    while (sms.length === 0) {
      if (Date.now() > deadline) throw new Error('no retry SMS');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(sms[0]?.body).toContain('Responde CANCELAR o una nueva hora');

    const endpoint = { serverUrl: local.url, authToken: local.authToken };
    const reply = await textHablo(endpoint, { from: '+525512345678', body: 'mañana a las 9' });
    expect(reply).toMatch(/^Hablo: listo, llamo a la clínica Sunrise el /u);
    expect((await local.container.missions.recent(1))[0]).toMatchObject({
      status: 'scheduled',
      failure: 'requested',
    });
    expect(await textHablo(endpoint, { from: '+525512345678', body: 'STOP' })).toBeNull();
    expect(await textHablo(endpoint, { from: '+525512345678', body: 'Cancelar' })).toBe(
      'Hablo: listo, cancelé tu llamada a la clínica Sunrise.',
    );
    await request(local.url)
      .post('/twilio/sms')
      .type('form')
      .send({ From: '+525512345678', Body: 'Cancelar' })
      .expect(403);
  });

  it('skips the SMS when it is disabled, and still calls back', async () => {
    const { local, sms, lines } = await start(() => 'human', { SMS_ENABLED: 'false' });
    await intake(local);
    await settled(local);
    expect(sms).toEqual([]);
    expect(of(lines, 'callback').length).toBeGreaterThan(0);
  });
});

describe('outbound webhooks', () => {
  it('rejects unsigned requests, and requires the mission and a valid leg', async () => {
    const { local } = await start();
    await request(local.url)
      .post('/twilio/outbound?mission=ms_1')
      .type('form')
      .send({ CallSid: 'CA1' })
      .expect(403);
    const post = (path: string, params: Record<string, string>) =>
      request(local.url)
        .post(path)
        .set('X-Twilio-Signature', twilioSignature(local.authToken, `${local.url}${path}`, params))
        .type('form')
        .send(params);
    await post('/twilio/outbound', { CallSid: 'CA1' }).expect(400);
    await post('/twilio/outbound?mission=ms_1&leg=party', { CallSid: 'CA1' }).expect(400);
    const unknown = await post('/twilio/outbound?mission=ms_x&leg=callback', { CallSid: 'CA1' }).expect(200);
    expect(unknown.text).toContain('<Hangup/>');
    await post('/twilio/outbound/status', { CallStatus: 'busy' }).expect(204);
    await post('/twilio/outbound/status?mission=ms_x&leg=consult', { CallStatus: 'no-answer' }).expect(204);
    await post('/twilio/outbound/status?mission=ms_x&leg=callback', { CallStatus: 'completed' }).expect(204);
  });

  it('answers the demo receptionist number with its phone menu', async () => {
    const { local } = await start();
    const params = { CallSid: 'CArecep', From: '+15550001111' };
    const response = await request(local.url)
      .post('/twilio/receptionist')
      .set('X-Twilio-Signature', twilioSignature(local.authToken, `${local.url}/twilio/receptionist`, params))
      .type('form')
      .send(params)
      .expect(200);
    expect(response.text).toContain(`welcomeGreeting="${DEMO_CLINIC.greeting}"`);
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

describe('a returning caller (ADR 0019)', () => {
  const verified = { StirVerstat: 'TN-Validation-Passed-A' };

  it('is welcomed back by name, asks for "the clinic again", and can be forgotten', async () => {
    const { local } = await start();
    // First call, from a verified number: the whole mission, remembered when it ends.
    const first = await SimulatedCall.dial({
      serverUrl: local.url,
      authToken: local.authToken,
      from: '+525512345678',
      params: verified,
    });
    await first.call.say(
      'Hola, soy Ana Ruiz. Llama a la clínica Sunrise al +1 415 555 0134 para una cita de chequeo.',
      'es-MX',
    );
    await first.call.say('Sí', 'es-MX');
    await first.call.say('No, gracias', 'es-MX');
    await first.call.closed;
    await settled(local);

    // Second call: by name, and "otra vez" reuses the remembered clinic, number and goal.
    const second = await SimulatedCall.dial({
      serverUrl: local.url,
      authToken: local.authToken,
      from: '+525512345678',
      params: verified,
    });
    expect(second.twiml.greeting).toBe(welcomeBack('es-MX', 'Ana Ruiz'));
    const readBack = await second.call.say('Llama otra vez a la clínica, por favor.', 'es-MX');
    expect(readBack.text).toContain('¿Hago la llamada?');
    const [redraft] = await local.container.missions.recent(1);
    expect(redraft).toMatchObject({
      targetPhone: '+14155550134',
      goal: 'Book a check-up appointment next week',
      requesterName: 'Ana Ruiz',
      rememberCaller: true,
    });

    // "Forget me": the memory is gone and this call's mission will not be remembered.
    const forgotten = await second.call.say('Olvídame, por favor.', 'es-MX');
    expect(forgotten.text).toContain('ya olvidé');
    await second.call.hangUp();
    const third = await SimulatedCall.dial({
      serverUrl: local.url,
      authToken: local.authToken,
      from: '+525512345678',
      params: verified,
    });
    expect(third.twiml.greeting).not.toContain('de nuevo');
    await third.call.hangUp();
  });

  it('does not recognize the same number without a verified caller ID', async () => {
    const { local } = await start();
    await intake(local); // unverified: nothing is remembered
    await settled(local);
    const again = await SimulatedCall.dial({
      serverUrl: local.url,
      authToken: local.authToken,
      from: '+525512345678',
      params: verified,
    });
    expect(again.twiml.greeting).not.toContain('de nuevo');
    await again.call.hangUp();
  });
});

describe('demo mode with calls by typing next to real calls (ADR 0025)', () => {
  it('sends a phone caller’s mission out through Twilio, to the demo receptionist number', async () => {
    const twilio = new FakeCaller();
    const recorded: string[] = [];
    server = await startLocalServer({
      wait: instant,
      env: {
        OUTBOUND_MODE: 'demo',
        TWILIO_ACCOUNT_SID: `AC${'0'.repeat(32)}`,
        TWILIO_PHONE_NUMBER: '+19789515418',
        DEMO_RECEPTIONIST_NUMBER: '+19784044487',
        RECORD_CALLS: 'true',
      },
      twilioCaller: twilio,
      twilioMessenger: { sendSms: () => Promise.resolve() },
      recorder: { start: (callSid) => Promise.resolve(void recorded.push(callSid)) },
    });
    await intake(server);
    const deadline = Date.now() + 5000;
    while (twilio.calls.length === 0 && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 20));
    expect(twilio.calls).toHaveLength(1);
    expect(twilio.calls[0]).toMatchObject({
      leg: 'mission',
      to: '+19784044487',
      from: '+19789515418',
      machineDetection: false,
    });
    expect(twilio.calls[0]).not.toHaveProperty('simulated');
    const [mission] = await server.container.missions.recent(1);
    expect(mission).toMatchObject({ status: 'calling', requesterPhone: '+525512345678', attempts: 1 });
    // RECORD_CALLS (ADR 0027): the phone caller's leg was recorded.
    expect(recorded).toEqual([mission?.callSid]);
  });
});
