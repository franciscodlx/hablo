import { describe, expect, it } from 'vitest';

import {
  nextTryText,
  activeCallerLine,
  emptyLive,
  legLanguage,
  type LiveEvent,
  linesOf,
  type MissionView,
  reduceLive,
  statusText,
} from './live';

const at = (n: number) => `2026-12-11T10:00:0${n}.000Z`;
const call = (
  callSid: string,
  leg: 'intake' | 'mission' | 'consult' | 'callback',
  state: 'started' | 'ended',
  n: number,
): LiveEvent => ({
  type: 'call',
  conversationId: 'CA1',
  callSid,
  leg,
  state,
  at: at(n),
});
const mission: MissionView = {
  id: 'ms_1',
  status: 'calling',
  targetName: 'Clinic',
  targetPhone: '+14•••••0134',
  targetLanguage: 'en-US',
  requesterLanguage: 'es-MX',
  goal: 'Book',
  outcome: null,
  consults: [],
  failure: null,
  notified: false,
};

describe('live view model', () => {
  it('folds lines, calls, mission changes and SMS', () => {
    const events: LiveEvent[] = [
      call('CA1', 'intake', 'started', 0),
      {
        type: 'line',
        conversationId: 'CA1',
        callSid: 'CA1',
        leg: 'intake',
        speaker: 'caller',
        text: 'Hola',
        at: at(1),
      },
      call('CA1', 'intake', 'ended', 2),
      call('CA2', 'mission', 'started', 3),
      { type: 'mission', conversationId: 'CA1', mission, at: at(4) },
      call('CA3', 'consult', 'started', 5),
      { type: 'sms', conversationId: 'CA1', body: 'Hablo: listo', at: at(6) },
    ];
    const state = events.reduce(reduceLive, emptyLive);
    expect(state.calls.map((c) => [c.leg, c.active])).toEqual([
      ['intake', false],
      ['mission', true],
      ['consult', true],
    ]);
    expect(state.calls[0]?.startedAt).toBe(at(0));
    expect(activeCallerLine(state)?.callSid).toBe('CA3');
    expect(linesOf(state, ['intake'])).toHaveLength(1);
    expect(state.mission?.status).toBe('calling');
    expect(state.sms).toEqual([{ body: 'Hablo: listo', fromCaller: false }]);
  });

  it('has no caller line when only Hablo is on the phone', () => {
    const state = [
      call('CA1', 'intake', 'started', 0),
      call('CA1', 'intake', 'ended', 1),
      call('CA2', 'mission', 'started', 2),
    ].reduce(reduceLive, emptyLive);
    expect(activeCallerLine(state)).toBeNull();
  });

  it('knows which language each leg speaks, and describes the status', () => {
    expect(legLanguage('mission', mission, 'fr-FR')).toBe('en-US');
    expect(legLanguage('consult', mission, 'fr-FR')).toBe('es-MX');
    expect(legLanguage('intake', null, 'fr-FR')).toBe('fr-FR');
    expect(statusText(mission)).toBe('Hablo is on the phone');
    expect(
      statusText({
        ...mission,
        status: 'completed',
        outcome: { status: 'needs_caller', summary: '', callerSummary: '', details: [] },
      }),
    ).toBe('Needs you');
  });

  it('says when a scheduled mission tries again (ADR 0021)', () => {
    const scheduled: MissionView = {
      ...mission,
      status: 'scheduled',
      attempts: 1,
      nextAttemptAt: '2026-12-14T17:00:00Z',
    };
    expect(nextTryText(scheduled)).toMatch(/^Monday,? \d{1,2}:00 [AP]M$/u);
    expect(statusText(scheduled)).toBe('Waiting to try again');
    expect(nextTryText(mission)).toBeNull();
    expect(nextTryText({ ...scheduled, nextAttemptAt: 'nope' })).toBeNull();
  });
});
