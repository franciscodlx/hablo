import { describe, expect, it } from 'vitest';

import { CallDesk } from '../../../src/application/call-desk.js';
import { MissionDispatcher } from '../../../src/application/mission-dispatcher.js';
import { type Clock, type Messenger, silentLogger } from '../../../src/application/ports.js';
import { intakeTools } from '../../../src/application/tools/intake-tools.js';
import { type ToolContext } from '../../../src/application/tools/tool.js';
import { confirmMission, draftMission, type Mission } from '../../../src/domain/mission.js';
import { type OutboundRules } from '../../../src/domain/outbound-policy.js';
import { type RetryRules } from '../../../src/domain/retry-policy.js';
import {
  AcceptAllTickets,
  FakeCaller,
  MemoryMissions,
  ScriptedModel,
  SequentialIds,
} from '../../support/fakes.js';

/** A clock the test moves forward. Starts Thursday 2026-12-10, 10:00 in San Francisco. */
class MovingClock implements Clock {
  private at = new Date('2026-12-10T18:00:00Z').getTime();
  now(): Date {
    return new Date(this.at);
  }
  monotonicMs(): number {
    return this.at;
  }
  set(iso: string): void {
    this.at = Date.parse(iso);
  }
  advance(seconds: number): void {
    this.at += seconds * 1000;
  }
}

class FakeMessenger implements Messenger {
  readonly sent: { to: string; body: string }[] = [];
  sendSms(message: { to: string; from: string; body: string }): Promise<void> {
    this.sent.push({ to: message.to, body: message.body });
    return Promise.resolve();
  }
}

const RETRY: RetryRules = { maxAttempts: 3, afterSeconds: 1800, busySeconds: 600, horizonHours: 72 };

function harness(rules: Partial<OutboundRules> = {}, retry: Partial<RetryRules> = {}) {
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
        ...rules,
      },
      retry: { ...RETRY, ...retry },
      from: '+15550001111',
      answerUrl: (id, leg) => `https://h/outbound?mission=${id}&leg=${leg}`,
      statusCallbackUrl: (id, leg) => `https://h/status?mission=${id}&leg=${leg}`,
      ringTimeoutSeconds: 20,
      timeLimitSeconds: 300,
      machineDetection: true,
    },
  });
  const confirmed = (now: Date, targetPhone = '+14155550134'): Mission =>
    confirmMission(
      draftMission({
        id: 'ms_1',
        callSid: 'CAintake',
        requesterPhone: '+525512345678',
        requesterLanguage: 'es-MX',
        draft: {
          targetName: 'la clínica Sunrise',
          targetPhone,
          targetLanguage: 'en-US',
          goal: 'Book a check-up',
          facts: [],
          limits: [],
        },
        now,
      }),
      now,
    );
  const mission = async (): Promise<Mission> => (await missions.findById('ms_1'))!;
  return { clock, missions, caller, messenger, dispatcher, confirmed, mission };
}

describe('calls that span days (ADR 0021)', () => {
  it('tries again after no answer, texts the caller when, and gets through on the next try', async () => {
    const { clock, missions, caller, messenger, dispatcher, confirmed, mission } = harness();
    await missions.save(confirmed(clock.now()));
    await dispatcher.afterIntake('CAintake');
    await dispatcher.onCallStatus('ms_1', 'mission', 'no-answer', 'CAout1');

    expect(await mission()).toMatchObject({
      status: 'scheduled',
      failure: 'no-answer',
      attempts: 1,
      nextAttemptAt: '2026-12-10T18:30:00.000Z',
      notifiedAt: null,
    });
    expect(messenger.sent).toEqual([
      {
        to: '+525512345678',
        body: 'Hablo: todavía no pude hablar con la clínica Sunrise (nadie contestó). Lo vuelvo a intentar el jueves, 12:30 p.m. GMT-6 y te llamo con el resultado. Responde CANCELAR o una nueva hora, como «mañana 7».',
      },
    ]);
    // No callback for a try: only when the mission is over.
    expect(caller.calls.map((call) => call.leg)).toEqual(['mission']);

    expect(await dispatcher.dialDue()).toBe(0);
    clock.advance(1800);
    expect(await dispatcher.dialDue()).toBe(1);
    expect(await mission()).toMatchObject({ status: 'calling', attempts: 2, outboundCallSid: 'CAout2' });
    expect((await mission()).nextAttemptAt).toBeUndefined();
  });

  it('ignores a late status of an earlier try', async () => {
    const { clock, missions, dispatcher, confirmed, mission } = harness({}, { busySeconds: 60 });
    await missions.save(confirmed(clock.now()));
    await dispatcher.afterIntake('CAintake');
    await dispatcher.onCallStatus('ms_1', 'mission', 'busy', 'CAout1');
    clock.advance(60);
    await dispatcher.dialDue();
    await dispatcher.onCallStatus('ms_1', 'mission', 'busy', 'CAout1');
    expect(await mission()).toMatchObject({ status: 'calling', attempts: 2 });
  });

  it('gives up after the last try and tells the caller how many it made', async () => {
    const { clock, missions, caller, messenger, dispatcher, confirmed, mission } = harness(
      {},
      { maxAttempts: 2, busySeconds: 60 },
    );
    await missions.save(confirmed(clock.now()));
    await dispatcher.afterIntake('CAintake');
    await dispatcher.onCallStatus('ms_1', 'mission', 'busy', 'CAout1');
    clock.advance(60);
    await dispatcher.dialDue();
    await dispatcher.onCallStatus('ms_1', 'mission', 'busy', 'CAout2');

    expect(await mission()).toMatchObject({ status: 'failed', failure: 'busy', attempts: 2 });
    expect(messenger.sent.at(-1)?.body).toBe(
      'Hablo: no pude completar tu llamada a la clínica Sunrise: la línea estaba ocupada, después de 2 intentos. Llámame de nuevo para reintentar.',
    );
    expect(caller.calls.map((call) => call.leg)).toEqual(['mission', 'mission', 'callback']);
  });

  it('holds the first try of a closed place until it opens', async () => {
    const { clock, missions, caller, messenger, dispatcher, confirmed, mission } = harness();
    clock.set('2026-12-11T06:00:00Z'); // Thursday 22:00 in San Francisco
    const yes = confirmed(clock.now());
    expect(dispatcher.firstTryAt(yes)).toEqual({ at: new Date('2026-12-11T17:00:00Z'), reason: 'closed' });
    await missions.save(yes);
    await dispatcher.afterIntake('CAintake');

    expect(await mission()).toMatchObject({
      status: 'scheduled',
      failure: 'closed',
      attempts: 0,
      nextAttemptAt: '2026-12-11T17:00:00.000Z',
    });
    expect(caller.calls).toEqual([]);
    expect(messenger.sent[0]?.body).toContain('(están cerrados en este momento)');

    clock.set('2026-12-11T17:00:00Z');
    await dispatcher.dialDue();
    expect(await mission()).toMatchObject({ status: 'calling', attempts: 1 });
    expect(dispatcher.firstTryAt(yes)).toBeNull();
  });

  it('fails a closed place that opens beyond the horizon, and calls demo targets right away', async () => {
    const closed = harness({}, { horizonHours: 1 });
    closed.clock.set('2026-12-11T06:00:00Z');
    await closed.missions.save(closed.confirmed(closed.clock.now()));
    await closed.dispatcher.afterIntake('CAintake');
    expect(await closed.mission()).toMatchObject({ status: 'failed', failure: 'closed' });

    const demo = harness({ mode: 'demo', demoNumber: '+15550002222' });
    demo.clock.set('2026-12-11T06:00:00Z');
    await demo.missions.save(demo.confirmed(demo.clock.now()));
    await demo.dispatcher.afterIntake('CAintake');
    expect(await demo.mission()).toMatchObject({ status: 'calling', attempts: 1 });
  });

  it('does not text browser callers, and a blocked try fails the mission', async () => {
    const { clock, missions, messenger, dispatcher, confirmed, mission } = harness(
      { dailyLimit: 1 },
      { busySeconds: 60 },
    );
    await missions.save({ ...confirmed(clock.now()), requesterPhone: 'client:hablo-web-0123456789ab' });
    await dispatcher.afterIntake('CAintake');
    await dispatcher.onCallStatus('ms_1', 'mission', 'busy', 'CAout1');
    expect(await mission()).toMatchObject({ status: 'scheduled' });
    expect(messenger.sent).toEqual([]);

    clock.advance(60);
    await dispatcher.dialDue();
    expect(await mission()).toMatchObject({ status: 'failed', failure: 'blocked: daily call limit reached' });
  });

  it('retries a voicemail the desk detected (ADR 0021)', async () => {
    const { clock, missions, dispatcher, confirmed, mission } = harness();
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
    await missions.save(confirmed(clock.now()));
    await dispatcher.afterIntake('CAintake');
    const plan = await desk.answerOutbound({
      callSid: 'CAout1',
      missionId: 'ms_1',
      leg: 'mission',
      answeredBy: 'machine_end_beep',
    });
    expect(plan).toEqual({ kind: 'hangup' });
    expect(await mission()).toMatchObject({ status: 'scheduled', failure: 'voicemail' });
  });

  it('tells the caller at the "yes" that the place is closed (intake)', async () => {
    const { clock, missions, dispatcher } = harness();
    clock.set('2026-12-11T06:00:00Z');
    const tools = intakeTools({ missions, ids: new SequentialIds(), clock, dispatcher });
    const context = (callerTurns: number): ToolContext => ({
      callSid: 'CAintake',
      callerPhone: '+525512345678',
      language: 'es-MX',
      callerTurns,
    });
    const byName = (name: string) => tools.find((tool) => tool.spec.name === name)!;
    await byName('draft_mission').run(
      {
        targetName: 'la clínica Sunrise',
        targetPhone: '+1 415 555 0134',
        targetLanguage: 'en-US',
        goal: 'Book a check-up',
      },
      context(1),
    );
    const result = await byName('confirm_mission').run({}, context(2));
    expect(result.content).toContain('la clínica Sunrise is closed right now.');
    expect(result.content).toContain('Opens: viernes, 11:00 a.m. GMT-6');
  });
});
