import { describe, expect, it } from 'vitest';

import {
  attachOutboundCall,
  cancelMission,
  confirmMission,
  draftMission,
  failMission,
  type Mission,
  MissionError,
  recordOutcome,
  startCalling,
} from '../../../src/domain/mission.js';
import { decideDial, type OutboundRules, startOfDay } from '../../../src/domain/outbound-policy.js';
import { outboundOpening } from '../../../src/domain/phrases.js';

const now = new Date('2026-12-10T18:00:00Z');
const draft = draftMission({
  id: 'ms_1',
  callSid: 'CA1',
  requesterPhone: '+525512345678',
  requesterLanguage: 'es-MX',
  draft: {
    targetName: 'Clinic',
    targetPhone: '+14155550134',
    targetLanguage: 'en-US',
    goal: 'Book a check-up',
    facts: [],
    limits: [],
  },
  now,
});
const confirmed = confirmMission(draft, now);

describe('mission lifecycle (ADR 0009)', () => {
  it('starts with no calls, dials, attaches the call and records an outcome', () => {
    expect(draft).toMatchObject({
      attempts: 0,
      outboundCallSid: null,
      outcome: null,
      failure: null,
      finishedAt: null,
    });
    const calling = startCalling(confirmed, now);
    expect(calling).toMatchObject({ status: 'calling', attempts: 1, lastDialedAt: now.toISOString() });
    const attached = attachOutboundCall(calling, 'CAout');
    expect(attached.outboundCallSid).toBe('CAout');
    const done = recordOutcome(
      attached,
      { status: 'achieved', summary: ' Booked Tuesday 9 AM ', callerSummary: '', details: ['SF-1'] },
      now,
    );
    expect(done).toMatchObject({
      status: 'completed',
      // Without a caller-language summary, the English one is used.
      outcome: {
        status: 'achieved',
        summary: 'Booked Tuesday 9 AM',
        callerSummary: 'Booked Tuesday 9 AM',
        details: ['SF-1'],
      },
      finishedAt: now.toISOString(),
    });
    expect(
      recordOutcome(
        done,
        { status: 'partial', summary: 'Corrected', callerSummary: ' Corregido ', details: [] },
        now,
      ).outcome,
    ).toMatchObject({ status: 'partial', callerSummary: 'Corregido' });
    expect(failMission(done, 'ended-without-outcome', now)).toBe(done);
  });

  it('caps outcome details', () => {
    const many = Array.from({ length: 12 }, () => 'd'.repeat(400));
    const done = recordOutcome(
      startCalling(confirmed, now),
      { status: 'achieved', summary: 'ok', callerSummary: '', details: many },
      now,
    );
    expect(done.outcome?.details).toHaveLength(10);
    expect(done.outcome?.details[0]).toHaveLength(300);
  });

  it('rejects transitions out of order', () => {
    expect(() => startCalling(draft, now)).toThrow(MissionError);
    expect(() => attachOutboundCall(confirmed, 'CA')).toThrow(/has no call/u);
    expect(() =>
      recordOutcome(confirmed, { status: 'achieved', summary: 'x', callerSummary: '', details: [] }, now),
    ).toThrow(MissionError);
    expect(() =>
      recordOutcome(
        startCalling(confirmed, now),
        { status: 'achieved', summary: ' ', callerSummary: '', details: [] },
        now,
      ),
    ).toThrow(/summary/u);
    expect(() => cancelMission(startCalling(confirmed, now))).toThrow(/cannot be cancelled/u);
    expect(() => failMission(draft, 'x', now)).toThrow(/cannot fail/u);
  });

  it('fails confirmed or calling missions once', () => {
    const failed = failMission(startCalling(confirmed, now), 'busy', now);
    expect(failed).toMatchObject({ status: 'failed', failure: 'busy' });
    expect(failMission(failed, 'other', now)).toBe(failed);
    expect(failMission(confirmed, 'blocked: x', now).status).toBe('failed');
  });
});

describe('decideDial', () => {
  const rules: OutboundRules = {
    mode: 'live',
    habloNumbers: ['+15550001111'],
    demoNumber: '+15550002222',
    allowedPrefixes: ['+1', '+52'],
    dailyLimit: 2,
  };
  const target = (targetPhone: string): Mission => ({ ...confirmed, targetPhone });

  it('dials the real target in live mode within the rules', () => {
    expect(decideDial(confirmed, rules, 0)).toEqual({ ok: true, to: '+14155550134' });
  });

  it('blocks self-calls, loops, other countries and callers over the daily limit', () => {
    expect(decideDial(target('+525512345678'), rules, 0)).toEqual({
      ok: false,
      reason: 'the target is the caller',
    });
    expect(decideDial(target('+15550001111'), rules, 0)).toEqual({
      ok: false,
      reason: 'the target is Hablo itself',
    });
    expect(decideDial(target('+447700900123'), rules, 0)).toEqual({
      ok: false,
      reason: 'country not allowed',
    });
    expect(decideDial(confirmed, rules, 2)).toEqual({ ok: false, reason: 'daily call limit reached' });
    expect(decideDial(draft, rules, 0)).toEqual({ ok: false, reason: 'mission is draft' });
  });

  it('routes every call to the receptionist in demo mode, and dials nothing when off', () => {
    expect(decideDial(target('+447700900123'), { ...rules, mode: 'demo' }, 99)).toEqual({
      ok: true,
      to: '+15550002222',
    });
    expect(decideDial(confirmed, { ...rules, mode: 'demo', demoNumber: null }, 0)).toMatchObject({
      ok: false,
    });
    expect(decideDial(confirmed, { ...rules, mode: 'off' }, 0)).toEqual({
      ok: false,
      reason: 'outbound calls are disabled',
    });
    expect(decideDial(confirmed, { ...rules, mode: 'simulated' }, 99)).toEqual({
      ok: true,
      to: '+14155550134',
    });
  });

  it('counts the day in UTC', () => {
    expect(startOfDay(new Date('2026-12-10T23:59:00-06:00')).toISOString()).toBe('2026-12-11T00:00:00.000Z');
  });
});

describe('outboundOpening', () => {
  it('always discloses AI and on whose behalf, in the target language', () => {
    expect(outboundOpening('en-US', 'Ana Ruiz')).toBe(
      'Hello, this is Hablo, an AI assistant calling on behalf of Ana Ruiz.',
    );
    expect(outboundOpening('en-US', undefined)).toContain('on behalf of a client');
    expect(outboundOpening('es-MX', ' ')).toContain('inteligencia artificial');
    expect(outboundOpening('pt-BR', 'Ana')).toContain('em nome de Ana');
    expect(outboundOpening('fr-FR', undefined)).toContain("d'intelligence artificielle");
  });
});
