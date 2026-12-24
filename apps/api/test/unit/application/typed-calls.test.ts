import { describe, expect, it } from 'vitest';

import { MissionDispatcher } from '../../../src/application/mission-dispatcher.js';
import { type Clock, type PlaceCallRequest, silentLogger } from '../../../src/application/ports.js';
import { canManagePending } from '../../../src/domain/caller-memory.js';
import { confirmMission, draftMission, type Mission } from '../../../src/domain/mission.js';
import {
  decideDial,
  decideFollowUp,
  keepsHours,
  type OutboundRules,
} from '../../../src/domain/outbound-policy.js';
import { isHabloClient, isTextClient } from '../../../src/domain/phone.js';
import { type RetryRules } from '../../../src/domain/retry-policy.js';
import { loadConfig } from '../../../src/main/config.js';
import { TypedCallRouter } from '../../../src/main/container.js';
import { SqliteMissionRepository } from '../../../src/infrastructure/persistence/sqlite-mission-repository.js';
import { FakeCaller, MemoryMissions } from '../../support/fakes.js';

const TYPED = 'client:hablo-text-0123456789ab';
const BROWSER_VOICE = 'client:hablo-web-0123456789ab';
const PHONE = '+525512345678';

const now = new Date('2026-12-10T18:00:00Z');
const mission = (requesterPhone: string, targetPhone = '+14155550199', id = 'ms_1'): Mission =>
  confirmMission(
    draftMission({
      id,
      callSid: `CA${id}`,
      requesterPhone,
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

const demo: OutboundRules = {
  mode: 'demo',
  habloNumbers: ['+19789515418'],
  demoNumber: '+19784044487',
  allowedPrefixes: ['+1', '+52'],
  dailyLimit: 2,
  globalDailyLimit: 10,
};

describe('calls by typing stay on the simulated network (ADR 0025)', () => {
  it('tells typing clients from browser voice clients and phones', () => {
    expect(isTextClient(TYPED)).toBe(true);
    expect(isTextClient(BROWSER_VOICE)).toBe(false);
    expect(isTextClient(PHONE)).toBe(false);
    expect(isTextClient('client:hablo-text-xyz')).toBe(false);
    expect(isHabloClient(TYPED)).toBe(true);
    expect(isHabloClient(BROWSER_VOICE)).toBe(true);
    expect(isHabloClient('client:someone-else')).toBe(false);
    // Both kinds are issued by Hablo, so both may manage their pending calls and be called back.
    expect(canManagePending(TYPED, false)).toBe(true);
    expect(decideFollowUp(mission(TYPED), demo)).toEqual({ ok: true, to: TYPED });
  });

  it('dials the target as asked, on the simulated network, in demo and live, past every limit', () => {
    const spent = { caller: 99, all: 99 };
    expect(decideDial(mission(TYPED), demo, spent)).toEqual({
      ok: true,
      to: '+14155550199',
      keepsHours: false,
      simulated: true,
    });
    const live: OutboundRules = { ...demo, mode: 'live', trustedCallers: ['+525500000000'] };
    expect(decideDial(mission(TYPED), live, spent)).toMatchObject({ ok: true, simulated: true });
    expect(keepsHours(mission(TYPED), { ...live, trustedCallers: undefined })).toBe(false);
    // Phone callers keep the real rules: the demo receptionist, and the global cap.
    expect(decideDial(mission(PHONE), demo, { caller: 0, all: 0 })).toEqual({
      ok: true,
      to: '+19784044487',
      keepsHours: false,
    });
    expect(decideDial(mission(PHONE), demo, spent)).toMatchObject({ ok: false });
    expect(decideDial(mission(BROWSER_VOICE), demo, { caller: 0, all: 0 })).toMatchObject({
      to: '+19784044487',
    });
    // Off still means off.
    expect(decideDial(mission(TYPED), { ...demo, mode: 'off' }, spent)).toMatchObject({ ok: false });
  });

  it('does not count typed calls toward the daily limits', async () => {
    const repository = new SqliteMissionRepository(':memory:');
    const dialed = (m: Mission): Mission => ({ ...m, attempts: 2, lastDialedAt: now.toISOString() });
    await repository.save(dialed(mission(TYPED, '+14155550134', 'ms_typed')));
    await repository.save(dialed(mission(PHONE, '+14155550134', 'ms_phone')));
    expect(await repository.dialsSince(null, new Date(0))).toBe(2);
    expect(await repository.dialsSince(TYPED, new Date(0))).toBe(0);
    expect(await repository.dialsSince(PHONE, new Date(0))).toBe(2);
    repository.close();
  });

  it('routes typed calls to the simulated network and everything else to Twilio', async () => {
    const simulated = new FakeCaller();
    const twilio = new FakeCaller();
    const router = new TypedCallRouter(simulated, twilio);
    const call = (request: Partial<PlaceCallRequest>): PlaceCallRequest => ({
      leg: 'mission',
      to: '+14155550134',
      from: '+19789515418',
      answerUrl: 'https://h/outbound',
      statusCallbackUrl: 'https://h/status',
      timeoutSeconds: 20,
      timeLimitSeconds: 300,
      machineDetection: true,
      ...request,
    });
    await router.placeCall(call({ simulated: true }));
    await router.placeCall(call({ leg: 'consult', to: TYPED }));
    await router.placeCall(call({ leg: 'callback', to: TYPED }));
    await router.placeCall(call({}));
    await router.placeCall(call({ leg: 'callback', to: BROWSER_VOICE }));
    await router.placeCall(call({ leg: 'intake', to: PHONE }));
    expect(simulated.calls.map((c) => c.leg)).toEqual(['mission', 'consult', 'callback']);
    expect(twilio.calls.map((c) => c.leg)).toEqual(['mission', 'callback', 'intake']);
  });

  it('flags the dials of a typed mission and retries it within seconds, not minutes', async () => {
    let at = now.getTime();
    const clock: Clock = { now: () => new Date(at), monotonicMs: () => at };
    const missions = new MemoryMissions();
    const caller = new FakeCaller();
    const retry: RetryRules = { maxAttempts: 3, afterSeconds: 1800, busySeconds: 600, horizonHours: 72 };
    const dispatcher = new MissionDispatcher({
      missions,
      caller,
      clock,
      logger: silentLogger,
      settings: {
        rules: demo,
        retry,
        textRetry: { ...retry, afterSeconds: 30, busySeconds: 15 },
        from: '+19789515418',
        answerUrl: (id, leg) => `https://h/outbound?mission=${id}&leg=${leg}`,
        statusCallbackUrl: (id, leg) => `https://h/status?mission=${id}&leg=${leg}`,
        ringTimeoutSeconds: 20,
        timeLimitSeconds: 300,
        machineDetection: true,
      },
    });
    await missions.save(mission(TYPED));
    await dispatcher.afterIntake('CAms_1');
    expect(caller.calls[0]).toMatchObject({ simulated: true, to: '+14155550199', leg: 'mission' });

    await dispatcher.onCallStatus('ms_1', 'mission', 'busy', 'CAout1');
    const scheduled = await missions.findById('ms_1');
    expect(scheduled).toMatchObject({ status: 'scheduled' });
    expect(Date.parse(scheduled?.nextAttemptAt ?? '') - at).toBe(15_000);
    at += 15_000;
    await dispatcher.dialDue();
    expect(caller.calls).toHaveLength(2);
    expect(caller.calls[1]).toMatchObject({ simulated: true });

    // A phone caller's mission is a real dial, never flagged, with the real waits.
    await missions.save(mission(PHONE, '+14155550134', 'ms_2'));
    await dispatcher.afterIntake('CAms_2');
    // The demo receptionist answers with a menu: answering-machine detection would take it for a
    // voicemail greeting, so it is never asked for there.
    expect(caller.calls[2]).toMatchObject({ to: '+19784044487', machineDetection: false });
    expect(caller.calls[0]).toMatchObject({ machineDetection: true });
    expect(caller.calls[2]).not.toHaveProperty('simulated');
  });

  it('keeps the configured retry waits for typed calls only in simulated mode', () => {
    const base = { NODE_ENV: 'test', PUBLIC_BASE_URL: 'http://localhost:7310' };
    const simulated = loadConfig({ ...base, RETRY_BUSY_SECONDS: '8' });
    expect(simulated.textRetry).toEqual(simulated.retry);
    const demoConfig = loadConfig({
      ...base,
      OUTBOUND_MODE: 'demo',
      TWILIO_ACCOUNT_SID: `AC${'0'.repeat(32)}`,
      TWILIO_AUTH_TOKEN: 'token',
      TWILIO_PHONE_NUMBER: '+19789515418',
      DEMO_RECEPTIONIST_NUMBER: '+19784044487',
    });
    expect(demoConfig.retry).toMatchObject({ afterSeconds: 1800, busySeconds: 600 });
    expect(demoConfig.textRetry).toMatchObject({ afterSeconds: 30, busySeconds: 15, maxAttempts: 3 });
  });
});

describe('retry texts with real SMS (ADR 0026)', () => {
  it('asks callers outside Hablo’s country to call, since their replies cannot reach it', async () => {
    const at = now.getTime();
    const clock: Clock = { now: () => new Date(at), monotonicMs: () => at };
    const sent: { to: string; body: string }[] = [];
    const missions = new MemoryMissions();
    const dispatcher = new MissionDispatcher({
      missions,
      caller: new FakeCaller(),
      messenger: {
        sendSms: (message) => {
          sent.push({ to: message.to, body: message.body });
          return Promise.resolve();
        },
      },
      clock,
      logger: silentLogger,
      settings: {
        rules: demo,
        retry: { maxAttempts: 3, afterSeconds: 1800, busySeconds: 600, horizonHours: 72 },
        textRepliesFrom: '+1',
        from: '+19789515418',
        answerUrl: (id, leg) => `https://h/outbound?mission=${id}&leg=${leg}`,
        statusCallbackUrl: (id, leg) => `https://h/status?mission=${id}&leg=${leg}`,
        ringTimeoutSeconds: 20,
        timeLimitSeconds: 300,
        machineDetection: true,
      },
    });
    await missions.save(mission(PHONE, '+14155550134', 'ms_mx'));
    await missions.save(mission('+14155550111', '+14155550134', 'ms_us'));
    await dispatcher.afterIntake('CAms_mx');
    await dispatcher.afterIntake('CAms_us');
    await dispatcher.onCallStatus('ms_mx', 'mission', 'busy', 'CAout1');
    await dispatcher.onCallStatus('ms_us', 'mission', 'busy', 'CAout2');
    expect(sent.find((sms) => sms.to === PHONE)?.body).toContain('llámame al +1 978 951 5418');
    expect(sent.find((sms) => sms.to === '+14155550111')?.body).toContain('Responde CANCELAR');
  });
});
