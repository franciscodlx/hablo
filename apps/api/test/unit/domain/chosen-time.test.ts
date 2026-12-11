import { describe, expect, it } from 'vitest';

import { canManagePending } from '../../../src/domain/caller-memory.js';
import { chooseTime, chosenTimeZone, localClockText } from '../../../src/domain/chosen-time.js';
import {
  chooseCallTime,
  confirmMission,
  draftMission,
  isPending,
  MissionError,
  scheduleRetry,
  startCalling,
} from '../../../src/domain/mission.js';
import { pendingGreeting } from '../../../src/domain/phrases.js';

// Thursday 2026-12-10, 10:00 in San Francisco.
const now = new Date('2026-12-10T18:00:00Z');
const sf = { targetPhone: '+14155550134', callerPhone: '+525512345678' };

describe('chooseTime (ADR 0022)', () => {
  it('reads the wall clock where the call rings', () => {
    expect(chooseTime('2026-12-11T07:00', sf, now)).toEqual({
      ok: true,
      at: new Date('2026-12-11T15:00:00Z'),
      timeZone: 'America/Los_Angeles',
    });
    expect(chooseTime('2026-12-11 19:30', { ...sf, targetPhone: '+34912345678' }, now)).toMatchObject({
      at: new Date('2026-12-11T18:30:00Z'),
    });
  });

  it('crosses daylight saving time correctly', () => {
    // 2027-03-15 is after the US switch to PDT (UTC-7).
    const spring = new Date('2027-03-12T18:00:00Z');
    expect(chooseTime('2027-03-15T09:00', sf, spring)).toMatchObject({
      at: new Date('2027-03-15T16:00:00Z'),
    });
  });

  it('refuses nights, the past, far dates and nonsense', () => {
    expect(chooseTime('2026-12-11T06:30', sf, now)).toMatchObject({ ok: false });
    expect(chooseTime('2026-12-11T20:30', sf, now)).toMatchObject({ ok: false });
    expect(chooseTime('2026-12-10T08:00', sf, now)).toMatchObject({
      ok: false,
      problem: 'that time has already passed there',
    });
    expect(chooseTime('2026-12-25T09:00', sf, now)).toMatchObject({
      ok: false,
      problem: 'at most 7 days ahead',
    });
    expect(chooseTime('tomorrow at 7', sf, now)).toMatchObject({ ok: false });
    expect(chooseTime('2026-13-01T09:00', sf, now)).toMatchObject({ ok: false });
  });

  it('falls back to the caller’s zone, then UTC, and prints the local clock', () => {
    expect(chosenTimeZone('+819012345678', '+525512345678')).toBe('America/Mexico_City');
    expect(chosenTimeZone('+819012345678', 'client:hablo-web-0123456789ab')).toBe('UTC');
    expect(localClockText(now, 'America/Los_Angeles')).toBe('2026-12-10 10:00');
  });
});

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

describe('caller-chosen times on missions (ADR 0022)', () => {
  it('moves a waiting call and clears the choice once it is dialed', () => {
    const at = new Date('2026-12-11T15:00:00Z');
    const waiting = scheduleRetry(startCalling(confirmed, now), 'busy', new Date('2026-12-10T18:10:00Z'));
    expect(isPending(waiting)).toBe(true);
    const moved = chooseCallTime(waiting, at);
    expect(moved).toMatchObject({
      status: 'scheduled',
      failure: 'requested',
      nextAttemptAt: at.toISOString(),
      chosenAt: at.toISOString(),
    });
    expect(startCalling(moved, at).chosenAt).toBeUndefined();
    expect(() => chooseCallTime(confirmed, at)).toThrow(MissionError);
    expect(isPending(confirmed)).toBe(false);
  });

  it('only lets verified numbers and Hablo’s own web clients manage pending calls', () => {
    expect(canManagePending('+525512345678', true)).toBe(true);
    expect(canManagePending('+525512345678', false)).toBe(false);
    expect(canManagePending('client:hablo-web-0123456789ab', false)).toBe(true);
    expect(canManagePending('client:someone-else', false)).toBe(false);
  });

  it('greets with what is pending, and still says Hablo remembers', () => {
    expect(
      pendingGreeting('es-MX', {
        name: 'Ana Ruiz',
        remembers: true,
        targetName: 'la clínica Sunrise',
        when: 'viernes, 9:00 a.m. GMT-6',
      }),
    ).toBe(
      'Hola de nuevo, Ana. Soy Hablo, tu asistente de inteligencia artificial. Recuerdo tus llamadas recientes; si prefieres que las olvide, dímelo. Sigue pendiente tu llamada a la clínica Sunrise: la intento el viernes, 9:00 a.m. GMT-6. ¿La cambio o la cancelo, o llamo a alguien más?',
    );
    for (const language of ['en-US', 'pt-BR', 'fr-FR'] as const) {
      const text = pendingGreeting(language, {
        name: null,
        remembers: false,
        targetName: 'Sunrise',
        when: 'x',
      });
      expect(text).toContain('Sunrise');
      expect(text).toContain('Hablo');
    }
  });
});
