import { describe, expect, it } from 'vitest';

import { CallSession } from '../../../src/application/call-session.js';
import { MissionDispatcher } from '../../../src/application/mission-dispatcher.js';
import { missionPrompt } from '../../../src/application/mission-prompt.js';
import { silentLogger } from '../../../src/application/ports.js';
import { receptionistPrompt } from '../../../src/application/receptionist.js';
import { missionTools } from '../../../src/application/tools/mission-tools.js';
import { ToolBox, type ToolContext } from '../../../src/application/tools/tool.js';
import { confirmMission, draftMission, type Mission, startCalling } from '../../../src/domain/mission.js';
import { type OutboundRules } from '../../../src/domain/outbound-policy.js';
import {
  FakeCaller,
  FixedClock,
  instant,
  MemoryMissions,
  RecordingChannel,
  ScriptedModel,
  text,
} from '../../support/fakes.js';

const clock = new FixedClock();
const base = draftMission({
  id: 'ms_1',
  callSid: 'CAintake',
  requesterPhone: '+525512345678',
  requesterLanguage: 'es-MX',
  draft: {
    targetName: 'Sunrise Clinic',
    targetPhone: '+14155550134',
    targetLanguage: 'en-US',
    goal: 'Book a check-up next week',
    facts: ['Patient: Ana Ruiz, born 1960-02-01'],
    limits: ['Do not pay anything'],
    requesterName: 'Ana Ruiz',
  },
  now: clock.now(),
});
const confirmed = confirmMission(base, clock.now());

function dispatcher(rules: Partial<OutboundRules> = {}) {
  const missions = new MemoryMissions();
  const caller = new FakeCaller();
  const subject = new MissionDispatcher({
    missions,
    caller,
    clock,
    logger: silentLogger,
    settings: {
      rules: {
        mode: 'live',
        habloNumbers: [],
        demoNumber: null,
        allowedPrefixes: ['+1'],
        dailyLimit: 1,
        businessHours: false,
        ...rules,
      },
      from: '+15550001111',
      answerUrl: (id, leg) => `https://h/answer?mission=${id}&leg=${leg}`,
      statusCallbackUrl: (id, leg) => `https://h/status?mission=${id}&leg=${leg}`,
      retry: { maxAttempts: 1, afterSeconds: 1800, busySeconds: 600, horizonHours: 72 },
      ringTimeoutSeconds: 20,
      timeLimitSeconds: 300,
      machineDetection: true,
    },
  });
  return { subject, missions, caller };
}

describe('MissionDispatcher', () => {
  it('places the call with Twilio settings and records it', async () => {
    const { subject, missions, caller } = dispatcher();
    await missions.save(confirmed);
    expect(await subject.afterIntake('CAintake')).toMatchObject({
      status: 'calling',
      outboundCallSid: 'CAout1',
    });
    expect(caller.calls).toEqual([
      {
        to: '+14155550134',
        from: '+15550001111',
        leg: 'mission',
        answerUrl: 'https://h/answer?mission=ms_1&leg=mission',
        statusCallbackUrl: 'https://h/status?mission=ms_1&leg=mission',
        timeoutSeconds: 20,
        timeLimitSeconds: 300,
        machineDetection: true,
      },
    ]);
  });

  it('does nothing for an intake without a confirmed mission', async () => {
    const { subject, missions, caller } = dispatcher();
    expect(await subject.afterIntake('CAnone')).toBeNull();
    await missions.save(base);
    expect(await subject.afterIntake('CAintake')).toBeNull();
    expect(caller.calls).toHaveLength(0);
  });

  it('fails the mission when the policy blocks the dial', async () => {
    const { subject, missions, caller } = dispatcher();
    await missions.save({ ...startCalling(confirmed, clock.now()), id: 'ms_0', status: 'completed' });
    await missions.save(confirmed);
    expect(await subject.dispatch(confirmed)).toMatchObject({
      status: 'failed',
      failure: 'blocked: daily call limit reached',
    });
    // No mission call; the caller is still told (callback leg).
    expect(caller.calls.map((call) => call.leg)).toEqual(['callback']);
  });

  it('fails the mission when the call cannot be placed', async () => {
    const { subject, missions, caller } = dispatcher();
    caller.failWith = new Error('Twilio down');
    await missions.save(confirmed);
    expect(await subject.dispatch(confirmed)).toMatchObject({
      status: 'failed',
      failure: 'call-not-placed',
      attempts: 1,
    });
  });

  it('keeps what the call already recorded if the callee answered first', async () => {
    const { subject, missions, caller } = dispatcher();
    await missions.save(confirmed);
    caller.placeCall = async () => {
      const calling = (await missions.findById('ms_1'))!;
      await missions.save({ ...calling, status: 'completed' });
      return { callSid: 'CAfast' };
    };
    expect(await subject.dispatch(confirmed)).toMatchObject({ status: 'completed', outboundCallSid: null });
  });

  it('turns final call statuses into failures, only while calling', async () => {
    const { subject, missions } = dispatcher();
    await missions.save(startCalling(confirmed, clock.now()));
    await subject.onCallStatus('ms_1', 'mission', 'ringing');
    expect((await missions.findById('ms_1'))?.status).toBe('calling');
    await subject.onCallStatus('ms_1', 'mission', 'no-answer');
    expect(await missions.findById('ms_1')).toMatchObject({ status: 'failed', failure: 'no-answer' });
    await subject.onCallStatus('ms_1', 'mission', 'completed');
    expect((await missions.findById('ms_1'))?.failure).toBe('no-answer');
    await subject.onCallStatus('missing', 'mission', 'busy');
  });
});

describe('report_outcome', () => {
  const context: ToolContext = { callSid: 'CAout', callerPhone: '+1', language: 'en-US', callerTurns: 2 };

  it('records the outcome on the mission, and can be corrected', async () => {
    const missions = new MemoryMissions();
    await missions.save(startCalling(confirmed, clock.now()));
    const box = new ToolBox(missionTools({ missionId: 'ms_1', missions, clock }));
    expect(box.specs.map((spec) => spec.name)).toEqual([
      'press_keys',
      'wait_silently',
      'ask_caller',
      'report_outcome',
      'set_language',
      'end_call',
    ]);
    const call = (args: Record<string, unknown>) =>
      box.run({ id: 'c', name: 'report_outcome', arguments: args }, context);
    expect(
      (await call({ status: 'achieved', summary: 'Booked Tuesday 9 AM', details: ['SF-1234'] })).content,
    ).toMatch(/^Outcome recorded/u);
    expect(await missions.findById('ms_1')).toMatchObject({
      status: 'completed',
      outcome: { status: 'achieved', details: ['SF-1234'] },
    });
    await call({ status: 'partial', summary: 'Booked, but no morning slot' });
    expect((await missions.findById('ms_1'))?.outcome?.status).toBe('partial');
  });

  it('explains invalid reports and missing missions', async () => {
    const missions = new MemoryMissions();
    const box = new ToolBox(missionTools({ missionId: 'ms_1', missions, clock }));
    const call = (args: Record<string, unknown>) =>
      box.run({ id: 'c', name: 'report_outcome', arguments: args }, context);
    expect((await call({ status: 'great', summary: '' })).content).toMatch(/^Error/u);
    expect((await call({ status: 'achieved', summary: 'x' })).content).toBe(
      'Error: the mission no longer exists.',
    );
    await missions.save(base);
    expect((await call({ status: 'achieved', summary: 'x' })).content).toMatch(/cannot record an outcome/u);
  });
});

describe('prompts', () => {
  it('briefs the mission agent with goal, shareable facts and hard limits', () => {
    const prompt = missionPrompt(startCalling(confirmed, clock.now()), clock.now());
    expect(prompt).toContain('on behalf of Ana Ruiz');
    expect(prompt).toContain('MISSION BRIEF\nGoal: Book a check-up next week');
    expect(prompt).toContain('- Patient: Ana Ruiz, born 1960-02-01');
    expect(prompt).toContain('- Do not pay anything');
    expect(prompt).toContain('Speak English');
    expect(prompt).toContain('report_outcome');
    // From the first real calls (ADR 0026): no narration, no early goodbye, a second question allowed.
    expect(prompt).toContain('Never narrate what you do or think');
    expect(prompt).toContain('Do not say goodbye while the goal is still open');
    expect(prompt).toContain('you may ask twice per call');
  });

  it('falls back to safe defaults without a name, facts or limits', () => {
    const bare: Mission = { ...confirmed, facts: [], limits: [] };
    delete (bare as { requesterName?: string }).requesterName;
    const prompt = missionPrompt(bare, clock.now());
    expect(prompt).toContain('on behalf of your client');
    expect(prompt).toContain('- nothing beyond the goal');
    expect(prompt).toContain('- agree to payments, contracts');
  });

  it('gives the receptionist the clinic schedule', () => {
    expect(receptionistPrompt(clock.now())).toContain('Tuesday at 9:00 AM');
  });
});

describe('CallSession · opening spoken by the session', () => {
  it('waits for the other side, then says the opening and continues with the model in one reply', async () => {
    const channel = new RecordingChannel();
    const model = new ScriptedModel([[text('I need a check-up.')], [text('Great.')]]);
    const session = new CallSession({
      call: {
        callSid: 'CA',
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
    expect(session.messages).toEqual([]);
    await session.onCallerSpeech('Clinic, how can I help?');
    await session.onCallerSpeech('When?');
    expect(channel.replies).toEqual(['Hello, this is Hablo. I need a check-up.', 'Great.']);
    // The opening is spoken lazily, with the first words: the model's first request has not seen it yet,
    // its second one has (ADR 0013).
    expect(model.requests[0]?.messages.map((m) => m.role)).toEqual(['user']);
    expect(model.requests[1]?.messages.slice(0, 3)).toEqual([
      { role: 'user', text: 'Clinic, how can I help?' },
      { role: 'assistant', text: 'Hello, this is Hablo.', toolCalls: [] },
      { role: 'assistant', text: 'I need a check-up.', toolCalls: [] },
    ]);
  });
});
