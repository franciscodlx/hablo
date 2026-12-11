import { describe, expect, it } from 'vitest';

import { CallDesk } from '../../../src/application/call-desk.js';
import { intakePrompt } from '../../../src/application/intake-prompt.js';
import { MissionDispatcher } from '../../../src/application/mission-dispatcher.js';
import { type Clock, type Messenger, silentLogger } from '../../../src/application/ports.js';
import { intakeTools } from '../../../src/application/tools/intake-tools.js';
import { type Tool, type ToolContext } from '../../../src/application/tools/tool.js';
import {
  confirmMission,
  draftMission,
  type Mission,
  scheduleRetry,
  startCalling,
} from '../../../src/domain/mission.js';
import {
  AcceptAllTickets,
  FakeCaller,
  MemoryMissions,
  ScriptedModel,
  SequentialIds,
} from '../../support/fakes.js';

/** Starts Thursday 2026-12-10, 10:00 in San Francisco. */
class MovingClock implements Clock {
  private at = Date.parse('2026-12-10T18:00:00Z');
  now(): Date {
    return new Date(this.at);
  }
  monotonicMs(): number {
    return this.at;
  }
  set(iso: string): void {
    this.at = Date.parse(iso);
  }
}

class FakeMessenger implements Messenger {
  readonly sent: string[] = [];
  sendSms(message: { to: string; from: string; body: string }): Promise<void> {
    this.sent.push(message.body);
    return Promise.resolve();
  }
}

const ANA = '+525512345678';
const WEB = 'client:hablo-web-0123456789ab';

function harness() {
  const clock = new MovingClock();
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
      },
      retry: { maxAttempts: 3, afterSeconds: 1800, busySeconds: 600, horizonHours: 72 },
      from: '+15550001111',
      answerUrl: (id, leg) => `https://h/outbound?mission=${id}&leg=${leg}`,
      statusCallbackUrl: (id, leg) => `https://h/status?mission=${id}&leg=${leg}`,
      ringTimeoutSeconds: 20,
      timeLimitSeconds: 300,
      machineDetection: true,
    },
  });
  return { clock, missions, caller, messenger, dispatcher };
}

/** A call of `requester` that found the clinic busy and waits for its next try. */
function waiting(clock: Clock, requester = ANA, id = 'ms_1'): Mission {
  const now = clock.now();
  const yes = confirmMission(
    draftMission({
      id,
      callSid: `CA-${id}`,
      requesterPhone: requester,
      requesterLanguage: 'es-MX',
      draft: {
        targetName: 'la clínica Sunrise',
        targetPhone: '+14155550134',
        targetLanguage: 'en-US',
        goal: 'Book a check-up',
        facts: [],
        limits: [],
      },
      now,
    }),
    now,
  );
  return scheduleRetry(startCalling(yes, now), 'busy', new Date(now.getTime() + 600_000));
}

const context = (callerPhone: string, callerTurns = 1): ToolContext => ({
  callSid: 'CAagain',
  callerPhone,
  language: 'es-MX',
  callerTurns,
});

const named = (tools: readonly Tool[], name: string): Tool | undefined =>
  tools.find((tool) => tool.spec.name === name);

describe('pending calls (ADR 0022)', () => {
  it('cancels and moves a pending call of the same caller', async () => {
    const { clock, missions, dispatcher } = harness();
    await missions.save(waiting(clock));
    const tools = intakeTools(
      { missions, ids: new SequentialIds(), clock, dispatcher },
      { verified: true, managesPending: true },
    );

    const moved = await named(tools, 'reschedule_pending')!.run(
      { missionId: 'ms_1', localTime: '2026-12-11T07:00' },
      context(ANA),
    );
    expect(moved.content).toContain('At: viernes, 9:00 a.m. GMT-6');
    expect(await missions.findById('ms_1')).toMatchObject({
      status: 'scheduled',
      failure: 'requested',
      nextAttemptAt: '2026-12-11T15:00:00.000Z',
    });
    const night = await named(tools, 'reschedule_pending')!.run(
      { missionId: 'ms_1', localTime: '2026-12-11T05:00' },
      context(ANA),
    );
    expect(night.content).toMatch(/^Error: Hablo only calls between 07:00 and 20:00/u);

    const cancelled = await named(tools, 'cancel_pending')!.run({ missionId: 'ms_1' }, context(ANA));
    expect(cancelled.content).toMatch(/^Cancelled the call to la clínica Sunrise/u);
    expect(await missions.findById('ms_1')).toMatchObject({ status: 'cancelled' });
    expect((await missions.findById('ms_1'))?.nextAttemptAt).toBeUndefined();
  });

  it('never touches someone else’s call, and offers nothing to unverified callers', async () => {
    const { clock, missions, dispatcher } = harness();
    await missions.save(waiting(clock, '+525599999999', 'ms_other'));
    const tools = intakeTools(
      { missions, ids: new SequentialIds(), clock, dispatcher },
      { verified: true, managesPending: true },
    );
    const result = await named(tools, 'cancel_pending')!.run({ missionId: 'ms_other' }, context(ANA));
    expect(result.content).toMatch(/^Error: that is not one of their pending calls/u);
    expect(await missions.findById('ms_other')).toMatchObject({ status: 'scheduled' });

    const unverified = intakeTools({ missions, ids: new SequentialIds(), clock }, { verified: false });
    expect(named(unverified, 'cancel_pending')).toBeUndefined();
    expect(named(unverified, 'reschedule_pending')).toBeUndefined();
  });

  it('drafts a call for the time the caller chose, and waits for it without texting', async () => {
    const { clock, missions, caller, messenger, dispatcher } = harness();
    const tools = intakeTools({ missions, ids: new SequentialIds(), clock, dispatcher });
    const drafted = await named(tools, 'draft_mission')!.run(
      {
        targetName: 'la clínica Sunrise',
        targetPhone: '+1 415 555 0134',
        targetLanguage: 'en-US',
        goal: 'Book a check-up',
        callAtLocal: '2026-12-11T07:00',
      },
      { ...context(ANA), callSid: 'CAintake' },
    );
    expect(drafted.content).toContain('When: viernes, 9:00 a.m. GMT-6');
    expect(drafted.content).toContain('Local time there now: 2026-12-10 10:00.');
    const confirmed = await named(tools, 'confirm_mission')!.run(
      {},
      { ...context(ANA, 2), callSid: 'CAintake' },
    );
    expect(confirmed.content).toContain('for the time the caller chose.\nAt: viernes, 9:00 a.m. GMT-6');

    await dispatcher.afterIntake('CAintake');
    const [mission] = await missions.recent(1);
    expect(mission).toMatchObject({ status: 'scheduled', failure: 'requested', attempts: 0 });
    expect(caller.calls).toEqual([]);
    expect(messenger.sent).toEqual([]);

    // 7:00 is before the default hours (9:00), but the caller chose it: dialed then.
    clock.set('2026-12-11T15:00:00Z');
    await dispatcher.dialDue();
    expect((await missions.recent(1))[0]).toMatchObject({ status: 'calling', attempts: 1 });
    expect((await missions.recent(1))[0]?.chosenAt).toBeUndefined();
  });

  it('a new draft without a time drops the earlier choice, and a bad time is refused', async () => {
    const { clock, missions } = harness();
    const tools = intakeTools({ missions, ids: new SequentialIds(), clock });
    const draft = named(tools, 'draft_mission')!;
    const args = {
      targetName: 'la clínica Sunrise',
      targetPhone: '+14155550134',
      targetLanguage: 'en-US',
      goal: 'Book a check-up',
    };
    await draft.run({ ...args, callAtLocal: '2026-12-11T07:00' }, context(ANA));
    expect((await missions.findByCallSid('CAagain'))?.chosenAt).toBe('2026-12-11T15:00:00.000Z');
    await draft.run(args, context(ANA));
    expect((await missions.findByCallSid('CAagain'))?.chosenAt).toBeUndefined();
    expect((await draft.run({ ...args, callAtLocal: 'mañana' }, context(ANA))).content).toMatch(
      /^Error: callAtLocal:/u,
    );
  });

  it('greets a web caller with their pending call and lists it for the model', async () => {
    const { clock, missions, dispatcher } = harness();
    await missions.save(waiting(clock, WEB));
    const desk = new CallDesk({
      model: new ScriptedModel([]),
      missions,
      tickets: new AcceptAllTickets(),
      ids: new SequentialIds(),
      clock,
      logger: silentLogger,
      maxConcurrentCalls: 5,
      dispatcher,
    });
    const plan = await desk.answer({ callSid: 'CAagain', from: WEB, language: 'es-MX' });
    expect(plan).toMatchObject({
      kind: 'connect',
      greeting: expect.stringContaining(
        'Sigue pendiente tu llamada a la clínica Sunrise: la intento el jueves',
      ),
    });

    // A phone number without carrier verification hears the usual greeting.
    await missions.save(waiting(clock, ANA, 'ms_ana'));
    const plain = await desk.answer({ callSid: 'CAplain', from: ANA, language: 'es-MX' });
    expect(plain).toMatchObject({ greeting: expect.stringContaining('Dime a quién necesitas que llame') });

    const prompt = intakePrompt({
      language: 'es-MX',
      now: clock.now(),
      pending: [
        {
          missionId: 'ms_1',
          targetName: 'la clínica Sunrise',
          when: 'jueves, 12:10 p.m. GMT-6',
          localNow: '2026-12-10 10:00',
          reason: 'busy',
        },
      ],
    });
    expect(prompt).toContain(
      '- mission ms_1: la clínica Sunrise. Next try: jueves, 12:10 p.m. GMT-6 (waiting because: busy). Local time there now: 2026-12-10 10:00.',
    );
  });
});
