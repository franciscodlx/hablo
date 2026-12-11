import { describe, expect, it } from 'vitest';

import { isOpen, nextOpening, timeZonesFor } from '../../../src/domain/business-hours.js';
import {
  cancelMission,
  confirmMission,
  draftMission,
  failMission,
  isDue,
  type Mission,
  MissionError,
  scheduleRetry,
  startCalling,
} from '../../../src/domain/mission.js';
import { keepsHours, type OutboundRules } from '../../../src/domain/outbound-policy.js';
import { retrySms, smsSummary, whenWords } from '../../../src/domain/phrases.js';
import { isRetryable, planFirstCall, planRetry, type RetryRules } from '../../../src/domain/retry-policy.js';

describe('business hours (ADR 0021)', () => {
  it('knows the time zones a number may ring in', () => {
    expect(timeZonesFor('+14155550134')).toEqual(['America/Los_Angeles']);
    expect(timeZonesFor('+12125550134')).toEqual(['America/New_York']);
    expect(timeZonesFor('+16025550134')).toEqual(['America/Phoenix']);
    expect(timeZonesFor('+15555550134')).toHaveLength(4);
    expect(timeZonesFor('+525512345678')).toEqual(['America/Mexico_City']);
    expect(timeZonesFor('+526641234567')).toEqual(['America/Tijuana']);
    expect(timeZonesFor('+34912345678')).toEqual(['Europe/Madrid']);
    expect(timeZonesFor('+351212345678')).toEqual(['Europe/Lisbon']);
    expect(timeZonesFor('+819012345678')).toEqual([]);
  });

  it('is open on weekdays from 9:00 to 16:45 local time', () => {
    const sf = '+14155550134';
    // Thursday 2026-12-10: 10:00 in San Francisco (PST, UTC-8).
    expect(isOpen(sf, new Date('2026-12-10T18:00:00Z'))).toBe(true);
    expect(isOpen(sf, new Date('2026-12-10T16:59:00Z'))).toBe(false); // 8:59
    expect(isOpen(sf, new Date('2026-12-11T00:45:00Z'))).toBe(true); // 16:45
    expect(isOpen(sf, new Date('2026-12-11T01:00:00Z'))).toBe(false); // 17:00
    expect(isOpen(sf, new Date('2026-12-12T18:00:00Z'))).toBe(false); // Saturday
    expect(isOpen('+819012345678', new Date('2026-12-12T18:00:00Z'))).toBe(true); // unknown: always
  });

  it('finds the next opening, past nights and weekends', () => {
    const sf = '+14155550134';
    const open = new Date('2026-12-10T18:00:00Z');
    expect(nextOpening(sf, open)).toBe(open);
    // Thursday 20:00 PST → Friday 9:00 PST.
    expect(nextOpening(sf, new Date('2026-12-11T04:00:00Z')).toISOString()).toBe('2026-12-11T17:00:00.000Z');
    // Friday 18:00 PST → Monday 9:00 PST.
    expect(nextOpening(sf, new Date('2026-12-12T02:00:00Z')).toISOString()).toBe('2026-12-14T17:00:00.000Z');
    // Madrid (CET, UTC+1): Saturday → Monday 9:00.
    expect(nextOpening('+34912345678', new Date('2026-12-12T12:00:00Z')).toISOString()).toBe(
      '2026-12-14T08:00:00.000Z',
    );
  });

  it('opens an unknown US area code only when every US zone is open', () => {
    // 9:00 Pacific is 12:00 Eastern: the first moment all four zones are open.
    expect(nextOpening('+15555550134', new Date('2026-12-10T13:00:00Z')).toISOString()).toBe(
      '2026-12-10T17:00:00.000Z',
    );
  });
});

const now = new Date('2026-12-10T18:00:00Z');
const confirmed = confirmMission(
  draftMission({
    id: 'ms_1',
    callSid: 'CA1',
    requesterPhone: '+525512345678',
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
const calling = startCalling(confirmed, now);
const rules: RetryRules = { maxAttempts: 3, afterSeconds: 1800, busySeconds: 600, horizonHours: 72 };

describe('scheduled missions (ADR 0021)', () => {
  it('schedules another try, dials it when due, and can still be cancelled', () => {
    const at = new Date('2026-12-10T18:30:00Z');
    const scheduled = scheduleRetry(calling, 'no-answer', at);
    expect(scheduled).toMatchObject({ status: 'scheduled', failure: 'no-answer', outboundCallSid: null });
    expect(scheduled.nextAttemptAt).toBe(at.toISOString());
    expect(isDue(scheduled, now)).toBe(false);
    expect(isDue(scheduled, at)).toBe(true);
    expect(isDue(calling, at)).toBe(false);

    const again = startCalling(scheduled, at);
    expect(again).toMatchObject({ status: 'calling', attempts: 2 });
    expect(again.nextAttemptAt).toBeUndefined();
    expect(cancelMission(scheduled)).toMatchObject({ status: 'cancelled' });
    expect(cancelMission(scheduled).nextAttemptAt).toBeUndefined();
    expect(failMission(scheduled, 'blocked: daily call limit reached', at)).toMatchObject({
      status: 'failed',
    });
  });

  it('only schedules missions that are waiting to be dialed', () => {
    const done: Mission = { ...calling, status: 'completed' };
    expect(() => scheduleRetry(done, 'busy', now)).toThrow(MissionError);
  });
});

describe('planRetry (ADR 0021)', () => {
  it('retries what reached nobody, sooner after a busy line', () => {
    expect(['no-answer', 'busy', 'voicemail', 'hablo-busy'].every(isRetryable)).toBe(true);
    expect(['ended-without-outcome', 'call-failed', 'canceled', 'blocked: x'].some(isRetryable)).toBe(false);

    expect(planRetry(calling, 'no-answer', now, rules, false)).toEqual({
      retry: true,
      at: new Date('2026-12-10T18:30:00Z'),
    });
    expect(planRetry(calling, 'busy', now, rules, false)).toEqual({
      retry: true,
      at: new Date('2026-12-10T18:10:00Z'),
    });
    expect(planRetry(calling, 'ended-without-outcome', now, rules, false)).toEqual({ retry: false });
  });

  it('stops after the last try, and never past the horizon', () => {
    expect(planRetry({ ...calling, attempts: 3 }, 'busy', now, rules, false)).toEqual({ retry: false });
    const late = new Date(now.getTime() + 72 * 60 * 60 * 1000);
    expect(planRetry(calling, 'busy', late, rules, false)).toEqual({ retry: false });
  });

  it('waits for business hours when the call rings at the real place', () => {
    // Thursday 16:40 PST + 30 minutes is after closing: Friday 9:00 PST.
    const lateAfternoon = new Date('2026-12-11T00:40:00Z');
    expect(planRetry(calling, 'no-answer', lateAfternoon, rules, true)).toEqual({
      retry: true,
      at: new Date('2026-12-11T17:00:00Z'),
    });
  });

  it('holds the first try until the place opens, or gives up if that is too far', () => {
    expect(planFirstCall(confirmed, now, rules, true)).toBeNull();
    const night = new Date('2026-12-11T06:00:00Z');
    expect(planFirstCall({ ...confirmed, confirmedAt: night.toISOString() }, night, rules, true)).toEqual(
      new Date('2026-12-11T17:00:00Z'),
    );
    expect(planFirstCall(confirmed, night, rules, false)).toBeNull();
    const short = { ...rules, horizonHours: 1 };
    expect(planFirstCall({ ...confirmed, confirmedAt: night.toISOString() }, night, short, true)).toBe(
      'too-late',
    );
  });

  it('keeps hours only for live calls to the real place', () => {
    const live: OutboundRules = {
      mode: 'live',
      habloNumbers: [],
      demoNumber: '+15550002222',
      allowedPrefixes: ['+1'],
      dailyLimit: 5,
    };
    expect(keepsHours(confirmed, live)).toBe(true);
    expect(keepsHours(confirmed, { ...live, businessHours: false })).toBe(false);
    expect(keepsHours(confirmed, { ...live, mode: 'demo' })).toBe(false);
    expect(keepsHours(confirmed, { ...live, trustedCallers: ['+15550009999'] })).toBe(false);
  });
});

describe('retry wording (ADR 0021)', () => {
  it('says when, in the caller’s own time zone, with the zone', () => {
    const at = new Date('2026-12-11T17:00:00Z');
    const when = whenWords('es-MX', at, '+525512345678', '+14155550134');
    expect(when).toBe('viernes, 11:00 a.m. GMT-6');
    expect(retrySms('es-MX', { ...confirmed, failure: 'busy' }, when)).toBe(
      'Hablo: todavía no pude hablar con la clínica Sunrise (la línea estaba ocupada). Lo vuelvo a intentar el viernes, 11:00 a.m. GMT-6 y te llamo con el resultado. Responde CANCELAR o una nueva hora, como «mañana 7».',
    );
    expect(whenWords('en-US', at, 'client:hablo-web-0123456789ab', '+14155550134')).toBe(
      'Friday, 9:00 AM PST',
    );
    for (const language of ['en-US', 'pt-BR', 'fr-FR'] as const)
      expect(retrySms(language, { ...confirmed, failure: 'closed' }, 'x')).toContain('Sunrise');
  });

  it('counts the tries when the mission finally fails', () => {
    expect(smsSummary('es-MX', { ...confirmed, failure: 'no-answer', attempts: 3 })).toBe(
      'Hablo: no pude completar tu llamada a la clínica Sunrise: nadie contestó, después de 3 intentos. Llámame de nuevo para reintentar.',
    );
    expect(smsSummary('en-US', { ...confirmed, failure: 'closed', attempts: 0 })).toContain(
      'they are closed right now.',
    );
  });
});
