import { describe, expect, it } from 'vitest';

import { CallDesk } from '../../../src/application/call-desk.js';
import { CallSession } from '../../../src/application/call-session.js';
import { ConsultBroker, relayAnswerTool } from '../../../src/application/consult-broker.js';
import {
  callbackPrompt,
  consultPrompt,
  simulatedCallerPrompt,
} from '../../../src/application/follow-up-prompts.js';
import { MissionDispatcher } from '../../../src/application/mission-dispatcher.js';
import { type Messenger, silentLogger } from '../../../src/application/ports.js';
import { missionTools } from '../../../src/application/tools/mission-tools.js';
import { ToolBox, type ToolContext } from '../../../src/application/tools/tool.js';
import {
  askCaller,
  confirmMission,
  draftMission,
  failMission,
  type Mission,
  recordOutcome,
  startCalling,
} from '../../../src/domain/mission.js';
import { type OutboundRules } from '../../../src/domain/outbound-policy.js';
import {
  AcceptAllTickets,
  FakeCaller,
  FixedClock,
  instant,
  MemoryMissions,
  RecordingChannel,
  ScriptedModel,
  SequentialIds,
  text,
  tool,
} from '../../support/fakes.js';

const clock = new FixedClock();
const calling: Mission = startCalling(
  confirmMission(
    draftMission({
      id: 'ms_1',
      callSid: 'CAintake',
      requesterPhone: '+525512345678',
      requesterLanguage: 'es-MX',
      draft: {
        targetName: 'Sunrise Clinic',
        targetPhone: '+14155550134',
        targetLanguage: 'en-US',
        goal: 'Book a check-up',
        facts: [],
        limits: [],
        requesterName: 'Ana Ruiz',
      },
      now: clock.now(),
    }),
    clock.now(),
  ),
  clock.now(),
);
const completed = recordOutcome(
  calling,
  {
    status: 'achieved',
    summary: 'Booked Tuesday 9 AM',
    callerSummary: 'Quedó el martes 9 AM',
    details: ['SF-1'],
  },
  clock.now(),
);

class FakeMessenger implements Messenger {
  readonly sent: { to: string; from: string; body: string }[] = [];
  failWith: Error | null = null;
  sendSms(message: { to: string; from: string; body: string }): Promise<void> {
    if (this.failWith !== null) return Promise.reject(this.failWith);
    this.sent.push(message);
    return Promise.resolve();
  }
}

function harness(rules: Partial<OutboundRules> = {}) {
  const missions = new MemoryMissions();
  const caller = new FakeCaller();
  const messenger = new FakeMessenger();
  const dispatcher = new MissionDispatcher({
    missions,
    caller,
    messenger,
    clock,
    logger: silentLogger,
    settings: {
      rules: {
        mode: 'live',
        habloNumbers: ['+15550001111'],
        demoNumber: null,
        allowedPrefixes: ['+1'],
        dailyLimit: 5,
        ...rules,
      },
      from: '+15550001111',
      answerUrl: (id, leg) => `https://h/outbound?mission=${id}&leg=${leg}`,
      statusCallbackUrl: (id, leg) => `https://h/status?mission=${id}&leg=${leg}`,
      retry: { maxAttempts: 1, afterSeconds: 1800, busySeconds: 600, horizonHours: 72 },
      ringTimeoutSeconds: 20,
      timeLimitSeconds: 300,
      machineDetection: true,
    },
  });
  const waits: number[] = [];
  const broker = new ConsultBroker({
    missions,
    dispatcher,
    clock,
    logger: silentLogger,
    wait: (ms) => {
      waits.push(ms);
      return Promise.resolve();
    },
  });
  return { missions, caller, messenger, dispatcher, broker, waits };
}

function missionSession(model: ScriptedModel) {
  const channel = new RecordingChannel();
  const session = new CallSession({
    call: {
      callSid: 'CAout',
      callerPhone: '+1',
      language: 'en-US',
      greeting: 'Hello, this is Hablo.',
      greetingBy: 'session',
    },
    model,
    tools: new ToolBox([]),
    channel,
    clock,
    logger: silentLogger,
    systemPrompt: () => 'p',
    wait: instant,
  });
  return { session, channel };
}

describe('ConsultBroker (ADR 0011)', () => {
  it('records the question and calls the caller on a consult leg', async () => {
    const { missions, caller, broker } = harness();
    await missions.save(calling);
    expect(await broker.ask('ms_1', 'What is your date of birth?')).toMatch(/^Calling Ana Ruiz now/u);
    expect(caller.calls[0]).toMatchObject({
      leg: 'consult',
      to: '+525512345678',
      answerUrl: 'https://h/outbound?mission=ms_1&leg=consult',
    });
    expect((await missions.findById('ms_1'))?.consults).toMatchObject([{ status: 'asked' }]);
    expect(await broker.ask('ms_1', 'Another one?')).toBe(
      'Error: a question is already waiting for the caller',
    );
  });

  it('ties each question to its consult call: an earlier call ending leaves a newer question alone (ADR 0026)', async () => {
    const { missions, caller, broker, waits } = harness();
    await missions.save(calling);
    await broker.ask('ms_1', 'Date of birth?');
    expect(waits).toEqual([]); // the first consult dials at once
    // Calls to the caller ring longer than the business line (ADR 0026): 50 s, not the 20 s set here.
    expect(caller.calls[0]).toMatchObject({ leg: 'consult', machineDetection: false, timeoutSeconds: 50 });
    broker.lineUp('ms_1');
    expect(await broker.answer('ms_1', 'February 1, 1960', 'CAout1')).toBe(true);
    // Ana's first consult call is still saying goodbye when the next question comes (ADR 0026).
    setTimeout(() => {
      broker.lineDown('ms_1');
    }, 0);
    await broker.ask('ms_1', 'Tuesday at 9 or at 11:30?');
    // The second waits for that call to hang up, then for her phone to be free again.
    expect(waits.filter((ms) => ms === 500).length).toBeGreaterThan(0);
    expect(waits.at(-1)).toBeGreaterThan(11_000);
    expect((await missions.findById('ms_1'))?.consults.at(-1)).toMatchObject({
      status: 'asked',
      callSid: 'CAout2',
    });
    // The first consult call ends (and its status arrives) after the second question went out.
    await broker.unreachable('ms_1', 'CAout1');
    expect(await broker.answer('ms_1', 'too late', 'CAout1')).toBe(false);
    expect((await missions.findById('ms_1'))?.consults.at(-1)).toMatchObject({ status: 'asked' });
    expect(await broker.answer('ms_1', 'At 9, please', 'CAout2')).toBe(true);
    expect((await missions.findById('ms_1'))?.consults.at(-1)).toMatchObject({
      status: 'answered',
      answer: 'At 9, please',
    });
  });

  it('delivers the answer to the live mission call as a note', async () => {
    const { missions, broker } = harness();
    await missions.save(askCaller(calling, 'Date of birth?', clock.now()));
    const model = new ScriptedModel([[text('Thanks for waiting.')]]);
    const { session, channel } = missionSession(model);
    broker.attach('ms_1', session);
    expect(await broker.answer('ms_1', 'February 1, 1960')).toBe(true);
    expect(model.requests[0]?.messages.at(-1)).toEqual({
      role: 'user',
      text: '[Ana Ruiz answered your question "Date of birth?": February 1, 1960. Tell them now and carry on with the goal.]',
    });
    expect(channel.replies).toEqual(['Hello, this is Hablo. Thanks for waiting.']);
    expect(await broker.answer('ms_1', 'again')).toBe(false);
  });

  it('tells the mission call when the caller cannot be reached, once', async () => {
    const { missions, broker } = harness();
    await missions.save(askCaller(calling, 'Date of birth?', clock.now()));
    const model = new ScriptedModel([[text('Okay.')]]);
    const { session } = missionSession(model);
    broker.attach('ms_1', session);
    await broker.unreachable('ms_1');
    await broker.unreachable('ms_1');
    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]?.messages.at(-1)).toMatchObject({
      text: expect.stringMatching(/^\[Ana Ruiz could not be reached/u),
    });
    expect((await missions.findById('ms_1'))?.consults[0]?.status).toBe('unreachable');
  });

  it('settles quietly after the mission call ended, and handles missing missions', async () => {
    const { missions, broker } = harness();
    await missions.save(askCaller(calling, 'Date of birth?', clock.now()));
    broker.attach('ms_1', missionSession(new ScriptedModel([])).session);
    broker.detach('ms_1');
    expect(await broker.answer('ms_1', 'Feb 1')).toBe(true);
    expect(await broker.ask('missing', 'q?')).toBe('Error: the mission no longer exists.');
    expect(await broker.answer('missing', 'x')).toBe(false);
    await broker.unreachable('missing');
  });

  it('cannot consult when follow-up calls are not possible', async () => {
    const { missions, broker } = harness({ mode: 'off' });
    await missions.save(calling);
    expect(await broker.ask('ms_1', 'Date of birth?')).toMatch(/cannot be reached right now/u);
    expect((await missions.findById('ms_1'))?.consults[0]?.status).toBe('unreachable');
  });

  it('relay_answer passes the answer on', async () => {
    const { missions, broker } = harness();
    await missions.save(askCaller(calling, 'Date of birth?', clock.now()));
    const box = new ToolBox([relayAnswerTool('ms_1', broker)]);
    const context: ToolContext = { callSid: 'CAc', callerPhone: '+52', language: 'es-MX', callerTurns: 1 };
    const run = (args: Record<string, unknown>) =>
      box.run({ id: 'r', name: 'relay_answer', arguments: args }, context);
    expect((await run({})).content).toMatch(/^Error/u);
    expect((await run({ answer: 'Feb 1, 1960' })).content).toMatch(/^Passed on/u);
    expect((await run({ answer: 'again' })).content).toMatch(/already settled/u);
  });
});

describe('MissionDispatcher · telling the caller (ADR 0012)', () => {
  it('sends one SMS and places one callback, however many times it is asked', async () => {
    const { missions, caller, messenger, dispatcher } = harness();
    await missions.save(completed);
    await dispatcher.notify('ms_1');
    await dispatcher.notify('ms_1');
    expect(messenger.sent).toEqual([
      {
        to: '+525512345678',
        from: '+15550001111',
        body: 'Hablo: tu llamada a Sunrise Clinic. Quedó el martes 9 AM (SF-1)',
      },
    ]);
    expect(caller.calls.map((call) => call.leg)).toEqual(['callback']);
    expect((await missions.findById('ms_1'))?.notifiedAt).not.toBeNull();
  });

  it('still calls back when the SMS fails, and does nothing for missions in progress', async () => {
    const { missions, caller, messenger, dispatcher } = harness();
    messenger.failWith = new Error('10DLC not registered');
    await missions.save(calling);
    await dispatcher.notify('ms_1');
    expect(caller.calls).toHaveLength(0);
    await missions.save(completed);
    await dispatcher.notify('ms_1');
    expect(caller.calls.map((call) => call.leg)).toEqual(['callback']);
    await dispatcher.notify('missing');
  });

  it('never texts or calls a withheld number, nor anyone when outbound is off', async () => {
    const anonymous = harness();
    await anonymous.missions.save({ ...completed, requesterPhone: 'anonymous' });
    await anonymous.dispatcher.notify('ms_1');
    expect(anonymous.messenger.sent).toEqual([]);
    expect(anonymous.caller.calls).toEqual([]);

    const off = harness({ mode: 'off' });
    await off.missions.save(completed);
    await off.dispatcher.notify('ms_1');
    expect(off.messenger.sent).toEqual([]);
    expect(off.caller.calls).toEqual([]);
  });

  it('reports follow-ups that cannot be placed', async () => {
    const { caller, dispatcher } = harness();
    caller.failWith = new Error('Twilio down');
    expect(await dispatcher.placeFollowUp(completed, 'callback')).toBeNull();
  });

  it('tells the caller when the mission call ends without an outcome, and ignores other legs', async () => {
    const { missions, caller, dispatcher } = harness();
    await missions.save(calling);
    await dispatcher.onCallStatus('ms_1', 'callback', 'completed');
    expect((await missions.findById('ms_1'))?.status).toBe('calling');
    await dispatcher.onCallStatus('ms_1', 'mission', 'completed');
    expect(await missions.findById('ms_1')).toMatchObject({
      status: 'failed',
      failure: 'ended-without-outcome',
    });
    expect(caller.calls.map((call) => call.leg)).toEqual(['callback']);
    await dispatcher.onCallStatus('missing', 'mission', 'busy');
  });
});

describe('CallDesk · consult and callback legs', () => {
  function desk() {
    const parts = harness();
    const front = new CallDesk({
      model: new ScriptedModel([
        [text('¿Cuál es tu fecha de nacimiento?')],
        [tool('relay_answer', { answer: 'Feb 1' })],
        [],
      ]),
      missions: parts.missions,
      tickets: new AcceptAllTickets(),
      ids: new SequentialIds(),
      clock,
      logger: silentLogger,
      maxConcurrentCalls: 3,
      dispatcher: parts.dispatcher,
      broker: parts.broker,
      wait: instant,
    });
    return { ...parts, front };
  }

  it('connects a consult in the caller language, which asks and relays the answer', async () => {
    const { front, missions } = desk();
    await missions.save(askCaller(calling, 'Date of birth?', clock.now()));
    expect(
      await front.answerOutbound({ callSid: 'CAc', missionId: 'ms_1', leg: 'consult', answeredBy: 'human' }),
    ).toEqual({
      kind: 'connect',
      ticket: 'ticket-CAc',
      language: 'es-MX',
      // Played the moment Ana picks up (ADR 0026).
      greeting: 'Hola Ana Ruiz, soy Hablo. Estoy en la llamada con Sunrise Clinic y necesitan un dato tuyo.',
      // Her "¿Bueno?" must not cut the greeting or the question (ADR 0026).
      toCaller: true,
    });
    const channel = new RecordingChannel();
    const opened = await front.open({ callSid: 'CAc', from: '+1', ticket: 'ticket-CAc' }, channel);
    if (!opened.ok) throw new Error('not opened');
    await opened.session.onCallerSpeech('¿Sí? Dime.');
    expect(channel.replies[0]).toBe('¿Cuál es tu fecha de nacimiento?');
    await opened.session.onCallerSpeech('El primero de febrero');
    expect((await missions.findById('ms_1'))?.consults[0]).toMatchObject({
      status: 'answered',
      answer: 'Feb 1',
    });
  });

  it('a consult that reaches a machine, or ends unanswered, settles as unreachable', async () => {
    const { front, missions } = desk();
    await missions.save(askCaller(calling, 'Date of birth?', clock.now()));
    expect(
      await front.answerOutbound({
        callSid: 'CAc',
        missionId: 'ms_1',
        leg: 'consult',
        answeredBy: 'machine_start',
      }),
    ).toEqual({
      kind: 'hangup',
    });
    expect((await missions.findById('ms_1'))?.consults[0]?.status).toBe('unreachable');

    await missions.save(askCaller((await missions.findById('ms_1'))!, 'Insurance?', clock.now()));
    await front.answerOutbound({ callSid: 'CAc2', missionId: 'ms_1', leg: 'consult', answeredBy: 'human' });
    await front.open({ callSid: 'CAc2', from: '+1', ticket: 'ticket-CAc2' }, new RecordingChannel());
    await front.release('CAc2');
    expect((await missions.findById('ms_1'))?.consults[1]?.status).toBe('unreachable');
  });

  it('leaves the result on the caller’s voicemail after the beep (ADR 0026)', async () => {
    const { front, missions, caller, dispatcher } = desk();
    await missions.save(completed);
    expect(
      await front.answerOutbound({
        callSid: 'CAb',
        missionId: 'ms_1',
        leg: 'callback',
        answeredBy: 'machine_end_beep',
      }),
    ).toEqual({
      kind: 'message',
      language: 'es-MX',
      message:
        'Hola Ana Ruiz, soy Hablo, te llamo con el resultado de tu llamada a Sunrise Clinic. Quedó el martes 9 AM Hasta luego.',
    });
    // The callback asks Twilio to wait for the beep; the consult never asks for detection.
    await dispatcher.placeFollowUp(completed, 'callback');
    expect(caller.calls.at(-1)).toMatchObject({
      leg: 'callback',
      machineDetection: true,
      leaveMessage: true,
    });
  });

  it('calls back only finished missions, opening with the result in the caller language', async () => {
    const { front, missions } = desk();
    await missions.save(calling);
    expect(
      await front.answerOutbound({ callSid: 'CAb', missionId: 'ms_1', leg: 'callback', answeredBy: 'human' }),
    ).toEqual({
      kind: 'hangup',
    });
    await missions.save(completed);
    await front.answerOutbound({ callSid: 'CAb', missionId: 'ms_1', leg: 'callback', answeredBy: undefined });
    const opened = await front.open(
      { callSid: 'CAb', from: '+1', ticket: 'ticket-CAb' },
      new RecordingChannel(),
    );
    expect(opened).toMatchObject({ ok: true, purpose: { kind: 'callback', missionId: 'ms_1' } });
    await front.release('CAb');
  });

  it('plays the caller in-process for the simulated network', () => {
    const { front } = desk();
    const session = front.openLocalCaller(new RecordingChannel(), 'es-MX', 'Ana Ruiz');
    expect(session.messages[0]).toMatchObject({ role: 'assistant', text: '¿Bueno?' });
    expect(front.openLocalCaller(new RecordingChannel(), 'fr-FR', undefined).messages[0]).toMatchObject({
      text: 'Allô ?',
    });
  });
});

describe('mission tools · menus, hold and consults (ADR 0011, 0013)', () => {
  const context: ToolContext = { callSid: 'CAout', callerPhone: '+1', language: 'en-US', callerTurns: 1 };

  it('press_keys plays tones quietly; wait_silently keeps quiet', async () => {
    const box = new ToolBox(missionTools({ missionId: 'ms_1', missions: new MemoryMissions(), clock }));
    const run = (name: string, args: Record<string, unknown> = {}) =>
      box.run({ id: 'x', name, arguments: args }, context);
    expect(await run('press_keys', { digits: '1w#' })).toMatchObject({
      effects: { sendDigits: '1w#', quiet: true },
    });
    expect((await run('press_keys', { digits: 'abc' })).content).toMatch(/^Error: digits/u);
    expect(await run('wait_silently')).toMatchObject({ effects: { quiet: true } });
  });

  it('ask_caller needs a consultant and a real question', async () => {
    const box = new ToolBox(missionTools({ missionId: 'ms_1', missions: new MemoryMissions(), clock }));
    const run = (args: Record<string, unknown>) =>
      box.run({ id: 'x', name: 'ask_caller', arguments: args }, context);
    expect((await run({ question: 'Date of birth?' })).content).toMatch(
      /cannot be reached during this call/u,
    );
    expect((await run({ question: 'x' })).content).toMatch(/^Error/u);
    const asked: string[] = [];
    const withConsultant = new ToolBox(
      missionTools({
        missionId: 'ms_1',
        missions: new MemoryMissions(),
        clock,
        consultant: { ask: (_id, question) => (asked.push(question), Promise.resolve('Calling now.')) },
      }),
    );
    expect(
      (
        await withConsultant.run(
          { id: 'y', name: 'ask_caller', arguments: { question: 'Date of birth?' } },
          context,
        )
      ).content,
    ).toBe('Calling now.');
    expect(asked).toEqual(['Date of birth?']);
  });
});

describe('CallSession · quiet turns, keys, notes and menus', () => {
  it('a quiet turn says nothing (no "didn\'t catch that"), sends tones and keeps the opening for later', async () => {
    const press = {
      spec: { name: 'press', description: '', inputSchema: {} },
      run: () => Promise.resolve({ content: 'ok', effects: { sendDigits: '1', quiet: true } }),
    };
    const model = new ScriptedModel([[tool('press')], [], [text('I need a check-up.')]]);
    const channel = new RecordingChannel();
    const session = new CallSession({
      call: {
        callSid: 'CA',
        callerPhone: '+1',
        language: 'en-US',
        greeting: 'Hello, this is Hablo.',
        greetingBy: 'session',
      },
      model,
      tools: new ToolBox([press]),
      channel,
      clock,
      logger: silentLogger,
      systemPrompt: () => 'p',
      wait: instant,
    });
    await session.onCallerSpeech('For appointments, press 1.');
    expect(channel.digits).toEqual(['1']);
    expect(channel.replies).toEqual(['']);
    await session.onCallerSpeech('Maya speaking, how can I help?');
    expect(channel.replies.at(-1)).toBe('Hello, this is Hablo. I need a check-up.');
  });

  it('notes do not count as caller turns, and are ignored once the call ended', async () => {
    const model = new ScriptedModel([[text('Thanks.')]]);
    const { session } = missionSession(model);
    await session.onNote('Ana answered: Feb 1');
    expect(model.requests[0]?.messages).toEqual([{ role: 'user', text: '[Ana answered: Feb 1]' }]);
    await session.close();
    await session.onNote('late');
    expect(model.requests).toHaveLength(1);
  });

  it('in single-digit mode, each key is handed over at once', async () => {
    const model = new ScriptedModel([[text('Maya speaking.')]]);
    const session = new CallSession({
      call: { callSid: 'CA', callerPhone: '+1', language: 'en-US', greeting: 'Press 1.' },
      model,
      tools: new ToolBox([]),
      channel: new RecordingChannel(),
      clock,
      logger: silentLogger,
      systemPrompt: () => 'p',
      digitMode: 'single',
    });
    await session.onDigit('x');
    await session.onDigit('1');
    expect(model.requests).toHaveLength(1);
    expect(model.requests[0]?.messages.at(-1)).toEqual({ role: 'user', text: '(pressed 1)' });
  });
});

describe('follow-up prompts', () => {
  it('the consult prompt carries the question and speaks the caller language', () => {
    const prompt = consultPrompt(calling, 'Date of birth?', clock.now());
    expect(prompt).toContain('QUESTION FOR THE CALLER\nDate of birth?');
    expect(prompt).toContain('Speak Spanish');
    expect(prompt).toContain('relay_answer');
  });

  it('the callback prompt reports the outcome, answered questions, or the failure', () => {
    const answered = {
      ...completed,
      consults: [{ question: 'DOB?', answer: 'Feb 1', status: 'answered' as const, askedAt: '' }],
    };
    const prompt = callbackPrompt(answered, clock.now());
    expect(prompt).toContain('Say this first: Quedó el martes 9 AM');
    expect(prompt).toContain('Details you can give: SF-1');
    expect(prompt).toContain('They asked "DOB?"; Ana Ruiz answered "Feb 1".');
    const failed = callbackPrompt(failMission(calling, 'busy', clock.now()), clock.now());
    expect(failed).toContain('Lo siento, no pude completarla: la línea estaba ocupada.');
  });

  it('the simulated caller knows the demo facts', () => {
    expect(simulatedCallerPrompt('es-MX', undefined, clock.now())).toContain('You are Ana Ruiz');
    expect(simulatedCallerPrompt('en-US', 'Bo', clock.now())).toContain('February 1, 1960');
  });
});
