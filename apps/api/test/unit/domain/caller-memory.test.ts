import { describe, expect, it } from 'vitest';

import {
  callerIsVerified,
  type CallerProfile,
  isStale,
  rememberMission,
} from '../../../src/domain/caller-memory.js';
import {
  recordOutcome,
  confirmMission,
  draftMission,
  failMission,
  type Mission,
  startCalling,
} from '../../../src/domain/mission.js';

const now = new Date('2026-12-10T18:00:00Z');

function finished(targetName: string, targetPhone: string, outcome = true): Mission {
  const calling = startCalling(
    confirmMission(
      draftMission({
        id: `ms_${targetName}`,
        callSid: 'CA1',
        requesterPhone: '+525512345678',
        requesterLanguage: 'es-MX',
        draft: {
          targetName,
          targetPhone,
          targetLanguage: 'en-US',
          goal: 'Book a check-up',
          facts: [],
          limits: [],
          requesterName: 'Ana Ruiz',
        },
        now,
        rememberCaller: true,
      }),
      now,
    ),
    now,
  );
  return outcome
    ? recordOutcome(
        calling,
        {
          status: 'achieved',
          summary: 'Booked Tuesday 9 AM',
          callerSummary: 'Quedó tu cita el martes a las 9.',
          details: [],
        },
        now,
      )
    : failMission(calling, 'no-answer', now);
}

describe('caller memory (ADR 0019)', () => {
  it('trusts only caller IDs the carrier vouches for, or numbers Hablo dialed itself', () => {
    const phone = '+14155550134';
    expect(
      callerIsVerified({ callerPhone: phone, stirVerstat: 'TN-Validation-Passed-A', placedByHablo: false }),
    ).toBe(true);
    expect(
      callerIsVerified({ callerPhone: phone, stirVerstat: 'TN-Validation-Passed-B', placedByHablo: false }),
    ).toBe(false);
    expect(callerIsVerified({ callerPhone: phone, placedByHablo: false })).toBe(false);
    expect(callerIsVerified({ callerPhone: phone, placedByHablo: true })).toBe(true);
    expect(callerIsVerified({ callerPhone: 'client:hablo-web-0123456789ab', placedByHablo: true })).toBe(
      false,
    );
  });

  it('learns name, language, contacts (one per number) and the last calls, capped', () => {
    let profile: CallerProfile | null = null;
    for (const [name, phone] of [
      ['Clinic A', '+14155550001'],
      ['Clinic B', '+14155550002'],
      ['Clinic A', '+14155550001'],
      ['Landlord', '+14155550003'],
      ['School', '+14155550004'],
      ['Pharmacy', '+14155550005'],
      ['Bank', '+14155550006'],
    ] as const)
      profile = rememberMission(profile, finished(name, phone), now);
    expect(profile?.name).toBe('Ana Ruiz');
    expect(profile?.language).toBe('es-MX');
    expect(profile?.contacts.map((contact) => contact.name)).toEqual([
      'Bank',
      'Pharmacy',
      'School',
      'Landlord',
      'Clinic A',
    ]);
    expect(profile?.history).toHaveLength(3);
    expect(profile?.history[0]).toEqual({
      targetName: 'Bank',
      goal: 'Book a check-up',
      result: 'achieved',
      summary: 'Quedó tu cita el martes a las 9.',
      at: '2026-12-10',
    });
  });

  it('records failed calls by their reason, and ignores missions that never ran', () => {
    const failed = rememberMission(null, finished('Clinic', '+14155550001', false), now);
    expect(failed.history[0]).toMatchObject({ result: 'no-answer', summary: '' });
    const draft = { ...finished('Clinic', '+14155550001'), status: 'draft' as const };
    expect(rememberMission(failed, draft, now)).toBe(failed);
  });

  it('expires after 90 days without a mission', () => {
    const profile = rememberMission(null, finished('Clinic', '+14155550001'), now);
    expect(isStale(profile, new Date('2027-03-09T18:00:00Z'))).toBe(false);
    expect(isStale(profile, new Date('2027-03-11T18:00:00Z'))).toBe(true);
  });
});
