import { describe, expect, it } from 'vitest';

import { CallDesk } from '../../../src/application/call-desk.js';
import { MissionDispatcher } from '../../../src/application/mission-dispatcher.js';
import { silentLogger } from '../../../src/application/ports.js';
import { DEMO_CLINIC } from '../../../src/application/receptionist.js';
import { confirmMission, draftMission, type Mission, startCalling } from '../../../src/domain/mission.js';
import { outboundOpening, phrasesFor } from '../../../src/domain/phrases.js';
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

function mission(overrides: Partial<Mission> = {}): Mission {
  return {
    ...draftMission({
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
    ...overrides,
  };
}

function setup(
  options: { maxConcurrentCalls?: number; model?: ScriptedModel; withDispatcher?: boolean } = {},
) {
  const missions = new MemoryMissions();
  const caller = new FakeCaller();
  const dispatcher = new MissionDispatcher({
    missions,
    caller,
    clock,
    logger: silentLogger,
    settings: {
      rules: {
        mode: 'simulated',
        habloNumbers: [],
        demoNumber: null,
        allowedPrefixes: ['+1'],
        dailyLimit: 5,
      },
      from: '+15550001111',
      answerUrl: (id, leg) => `https://hablo.example/twilio/outbound?mission=${id}&leg=${leg}`,
      statusCallbackUrl: (id, leg) => `https://hablo.example/twilio/outbound/status?mission=${id}&leg=${leg}`,
      ringTimeoutSeconds: 25,
      timeLimitSeconds: 600,
      machineDetection: true,
    },
  });
  const desk = new CallDesk({
    model: options.model ?? new ScriptedModel([]),
    missions,
    tickets: new AcceptAllTickets(),
    ids: new SequentialIds(),
    clock,
    logger: silentLogger,
    maxConcurrentCalls: options.maxConcurrentCalls ?? 2,
    wait: instant,
    ...(options.withDispatcher === false ? {} : { dispatcher }),
  });
  return { desk, missions, caller };
}

describe('CallDesk · intake', () => {
  it('answers with a ticket and a greeting in the caller probable language', () => {
    expect(setup().desk.answer({ callSid: 'CA1', from: '+525512345678' })).toEqual({
      kind: 'connect',
      ticket: 'ticket-CA1',
      language: 'es-MX',
      greeting: phrasesFor('es-MX').greeting,
    });
  });

  it('opens a session only with the ticket issued for that call', async () => {
    const { desk } = setup();
    desk.answer({ callSid: 'CA1', from: '+1' });
    expect(
      await desk.open({ callSid: 'CA1', from: '+1', ticket: undefined }, new RecordingChannel()),
    ).toEqual({
      ok: false,
      reason: 'invalid-ticket',
    });
    expect(
      (await desk.open({ callSid: 'CA1', from: '+1', ticket: 'ticket-CA2' }, new RecordingChannel())).ok,
    ).toBe(false);
    const opened = await desk.open(
      { callSid: 'CA1', from: '+1', ticket: 'ticket-CA1' },
      new RecordingChannel(),
    );
    expect(opened).toMatchObject({ ok: true, purpose: { kind: 'intake' } });
    expect(desk.activeCalls).toBe(1);
  });

  it('turns calls away politely at capacity, and frees the slot on release', async () => {
    const { desk } = setup({ maxConcurrentCalls: 1 });
    desk.answer({ callSid: 'CA1', from: '+1' });
    await desk.open({ callSid: 'CA1', from: '+1', ticket: 'ticket-CA1' }, new RecordingChannel());
    expect(desk.answer({ callSid: 'CA2', from: '+14155550134' })).toEqual({
      kind: 'busy',
      language: 'en-US',
      message: phrasesFor('en-US').busy,
    });
    expect(
      await desk.open({ callSid: 'CA2', from: '+1', ticket: 'ticket-CA2' }, new RecordingChannel()),
    ).toEqual({
      ok: false,
      reason: 'busy',
    });
    expect(desk.answerReceptionist({ callSid: 'CA3', from: '+1' })).toEqual({ kind: 'hangup' });
    await desk.release('CA1');
    expect(desk.answer({ callSid: 'CA2', from: '+1' }).kind).toBe('connect');
  });

  it('turns new callers away while draining, but keeps the calls in progress (ADR 0016)', async () => {
    const { desk } = setup();
    desk.answer({ callSid: 'CA1', from: '+1' });
    await desk.open({ callSid: 'CA1', from: '+1', ticket: 'ticket-CA1' }, new RecordingChannel());
    desk.startDraining();
    expect(desk.isDraining).toBe(true);
    expect(desk.answer({ callSid: 'CA2', from: '+525512345678' })).toEqual({
      kind: 'busy',
      language: 'es-MX',
      message: phrasesFor('es-MX').busy,
    });
    expect(desk.activeCalls).toBe(1);
  });

  it('dials the confirmed mission when its intake call ends, and only then', async () => {
    const { desk, missions, caller } = setup();
    desk.answer({ callSid: 'CAintake', from: '+525512345678' });
    await desk.open(
      { callSid: 'CAintake', from: '+525512345678', ticket: 'ticket-CAintake' },
      new RecordingChannel(),
    );
    await missions.save(confirmMission(mission(), clock.now()));
    const dialed = await desk.release('CAintake');
    expect(dialed).toMatchObject({ status: 'calling', outboundCallSid: 'CAout1', attempts: 1 });
    expect(caller.calls[0]).toMatchObject({
      to: '+14155550134',
      answerUrl: 'https://hablo.example/twilio/outbound?mission=ms_1&leg=mission',
    });
    expect(await desk.release('CAintake')).toBeNull();
  });

  it('records missions without dialing when no dispatcher is configured', async () => {
    const { desk, missions } = setup({ withDispatcher: false });
    desk.answer({ callSid: 'CAintake', from: '+1' });
    await desk.open({ callSid: 'CAintake', from: '+1', ticket: 'ticket-CAintake' }, new RecordingChannel());
    await missions.save(confirmMission(mission(), clock.now()));
    expect(await desk.release('CAintake')).toBeNull();
  });
});

describe('CallDesk · mission calls (ADR 0009)', () => {
  it('connects without a welcome greeting: Hablo waits for the callee to speak', async () => {
    const { desk, missions } = setup();
    await missions.save(startCalling(confirmMission(mission(), clock.now()), clock.now()));
    expect(
      await desk.answerOutbound({ callSid: 'CAout', missionId: 'ms_1', leg: 'mission', answeredBy: 'human' }),
    ).toEqual({
      kind: 'connect',
      ticket: 'ticket-CAout',
      language: 'en-US',
      greeting: null,
    });
  });

  it('opens a mission session that discloses AI first, then pursues the goal with the mission tools', async () => {
    const model = new ScriptedModel([[text("I'd like to book a check-up.")]]);
    const { desk, missions } = setup({ model });
    await missions.save(startCalling(confirmMission(mission(), clock.now()), clock.now()));
    await desk.answerOutbound({ callSid: 'CAout', missionId: 'ms_1', leg: 'mission', answeredBy: undefined });
    const channel = new RecordingChannel();
    const opened = await desk.open(
      { callSid: 'CAout', from: '+15550001111', ticket: 'ticket-CAout' },
      channel,
    );
    if (!opened.ok) throw new Error('not opened');
    expect(opened.purpose).toEqual({ kind: 'mission', missionId: 'ms_1' });
    await opened.session.onCallerSpeech('Sunrise Clinic, how can I help?');
    expect(channel.replies).toEqual([`${outboundOpening('en-US', 'Ana Ruiz')} I'd like to book a check-up.`]);
    expect(model.requests[0]?.system).toContain('MISSION BRIEF');
    expect(model.requests[0]?.tools.map((t) => t.name)).toEqual([
      'press_keys',
      'wait_silently',
      'ask_caller',
      'report_outcome',
      'set_language',
      'end_call',
    ]);
  });

  it('hangs up on answering machines and marks the mission failed', async () => {
    const { desk, missions } = setup();
    await missions.save(startCalling(confirmMission(mission(), clock.now()), clock.now()));
    expect(
      await desk.answerOutbound({
        callSid: 'CAout',
        missionId: 'ms_1',
        leg: 'mission',
        answeredBy: 'machine_start',
      }),
    ).toEqual({
      kind: 'hangup',
    });
    expect(await missions.findById('ms_1')).toMatchObject({ status: 'failed', failure: 'voicemail' });
  });

  it('hangs up when the mission is not being called, or Hablo is at capacity', async () => {
    const { desk, missions } = setup({ maxConcurrentCalls: 1 });
    expect(
      await desk.answerOutbound({ callSid: 'CAout', missionId: 'nope', leg: 'mission', answeredBy: 'human' }),
    ).toEqual({
      kind: 'hangup',
    });
    await missions.save(startCalling(confirmMission(mission(), clock.now()), clock.now()));
    desk.answer({ callSid: 'CA1', from: '+1' });
    await desk.open({ callSid: 'CA1', from: '+1', ticket: 'ticket-CA1' }, new RecordingChannel());
    expect(
      await desk.answerOutbound({ callSid: 'CAout', missionId: 'ms_1', leg: 'mission', answeredBy: 'human' }),
    ).toEqual({
      kind: 'hangup',
    });
    expect(await missions.findById('ms_1')).toMatchObject({ status: 'failed', failure: 'hablo-busy' });
  });

  it('refuses to open a mission session for a mission that is no longer calling', async () => {
    const { desk, missions } = setup();
    await missions.save(startCalling(confirmMission(mission(), clock.now()), clock.now()));
    await desk.answerOutbound({ callSid: 'CAout', missionId: 'ms_1', leg: 'mission', answeredBy: 'human' });
    await missions.save({ ...(await missions.findById('ms_1'))!, status: 'failed' });
    expect(
      await desk.open({ callSid: 'CAout', from: '+1', ticket: 'ticket-CAout' }, new RecordingChannel()),
    ).toEqual({
      ok: false,
      reason: 'mission-unavailable',
    });
  });
});

describe('CallDesk · demo receptionist (ADR 0010)', () => {
  it('answers its number with the clinic greeting and can hang up', async () => {
    const model = new ScriptedModel([[text('Goodbye!'), tool('end_call')], []]);
    const { desk } = setup({ model });
    expect(desk.answerReceptionist({ callSid: 'CAr', from: '+15550001111' })).toEqual({
      kind: 'connect',
      ticket: 'ticket-CAr',
      language: 'en-US',
      greeting: DEMO_CLINIC.greeting,
    });
    const channel = new RecordingChannel();
    const opened = await desk.open({ callSid: 'CAr', from: '+15550001111', ticket: 'ticket-CAr' }, channel);
    if (!opened.ok) throw new Error('not opened');
    await opened.session.onCallerSpeech('Thanks, bye');
    expect(channel.ends).toEqual([{ reason: 'completed' }]);
    expect(model.requests[0]?.system).toContain('FRONT DESK');
  });

  it('also runs in-process for the simulated network, without a slot', () => {
    const { desk } = setup();
    const session = desk.openLocalReceptionist(new RecordingChannel());
    expect(session.messages[0]).toMatchObject({ role: 'assistant', text: DEMO_CLINIC.greeting });
    expect(desk.activeCalls).toBe(0);
  });
});
