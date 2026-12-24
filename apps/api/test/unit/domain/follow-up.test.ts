import { describe, expect, it } from 'vitest';

import {
  askCaller,
  confirmMission,
  draftMission,
  markNotified,
  MissionError,
  needsNotification,
  openConsult,
  recordOutcome,
  settleConsult,
  startCalling,
} from '../../../src/domain/mission.js';
import { decideFollowUp, type OutboundRules } from '../../../src/domain/outbound-policy.js';
import {
  displayPhone,
  retrySms,
  callbackOpening,
  consultOpening,
  failureReport,
  type MissionReport,
  smsSummary,
} from '../../../src/domain/phrases.js';
import { SUPPORTED_LANGUAGES } from '../../../src/domain/language.js';

const now = new Date('2026-12-10T18:00:00Z');
const calling = startCalling(
  confirmMission(
    draftMission({
      id: 'ms_1',
      callSid: 'CA1',
      requesterPhone: '+525512345678',
      requesterLanguage: 'es-MX',
      draft: {
        targetName: 'Clinic',
        targetPhone: '+14155550134',
        targetLanguage: 'en-US',
        goal: 'Book it',
        facts: [],
        limits: [],
      },
      now,
    }),
    now,
  ),
  now,
);

describe('consults (ADR 0011)', () => {
  it('asks one question at a time, at most two per call, only while calling', () => {
    const asked = askCaller(calling, ' Date of birth? ', now);
    expect(openConsult(asked)).toEqual({
      question: 'Date of birth?',
      answer: null,
      status: 'asked',
      askedAt: now.toISOString(),
    });
    expect(() => askCaller(asked, 'Another?', now)).toThrow(/already waiting/u);
    const answered = settleConsult(asked, ' Feb 1 ');
    expect(answered.consults[0]).toMatchObject({ status: 'answered', answer: 'Feb 1' });
    expect(openConsult(answered)).toBeNull();
    const second = settleConsult(askCaller(answered, 'Insurance?', now), null);
    expect(second.consults[1]).toMatchObject({ status: 'unreachable', answer: null });
    expect(() => askCaller(second, 'Third?', now)).toThrow(/at most 2 questions/u);
    expect(() => askCaller(calling, '  ', now)).toThrow(/question is required/u);
    expect(() => askCaller({ ...calling, status: 'confirmed' }, 'q', now)).toThrow(MissionError);
    expect(() => settleConsult(calling, 'x')).toThrow(/no open question/u);
  });
});

describe('notification', () => {
  it('is needed once a mission is over, until marked', () => {
    expect(needsNotification(calling)).toBe(false);
    const done = recordOutcome(
      calling,
      { status: 'achieved', summary: 'ok', callerSummary: 'listo', details: [] },
      now,
    );
    expect(needsNotification(done)).toBe(true);
    expect(needsNotification(markNotified(done, now))).toBe(false);
  });
});

describe('decideFollowUp', () => {
  const rules: OutboundRules = {
    mode: 'live',
    habloNumbers: ['+15550001111'],
    demoNumber: null,
    allowedPrefixes: ['+1'],
    dailyLimit: 0,
  };
  it('calls the caller back in any calling mode, whatever the country or daily limit', () => {
    expect(decideFollowUp(calling, rules)).toEqual({ ok: true, to: '+525512345678' });
    expect(decideFollowUp(calling, { ...rules, mode: 'demo' })).toMatchObject({ ok: true });
    expect(decideFollowUp(calling, { ...rules, mode: 'off' })).toEqual({
      ok: false,
      reason: 'outbound calls are disabled',
    });
    expect(decideFollowUp({ ...calling, requesterPhone: 'anonymous' }, rules)).toEqual({
      ok: false,
      reason: 'no callback number',
    });
    expect(decideFollowUp({ ...calling, requesterPhone: '+15550001111' }, rules)).toEqual({
      ok: false,
      reason: 'the caller is Hablo itself',
    });
    // A spoofed caller ID must not turn the callback into toll fraud (ADR 0017).
    expect(decideFollowUp({ ...calling, requesterPhone: '+18765550134' }, rules)).toEqual({
      ok: false,
      reason: 'high-risk destination',
    });
  });
});

describe('follow-up phrases (ADR 0012)', () => {
  const success: MissionReport = {
    targetName: 'Sunrise Clinic',
    requesterName: 'Ana',
    outcome: {
      callerSummary: 'Quedó tu cita el martes.',
      details: ['Tuesday 9 AM', 'SF-1', 'Dr. Lee', 'ignored'],
    },
    failure: null,
  };
  const failed = (failure: string): MissionReport => ({
    targetName: 'Sunrise Clinic',
    outcome: null,
    failure,
  });

  it('opens callbacks and consults with the name and the target, in every language', () => {
    expect(callbackOpening('es-MX', success)).toBe(
      'Hola Ana, soy Hablo, te llamo con el resultado de tu llamada a Sunrise Clinic.',
    );
    expect(callbackOpening('en-US', { ...success, requesterName: undefined })).toBe(
      'Hi, this is Hablo, calling you back about your call to Sunrise Clinic.',
    );
    expect(consultOpening('en-US', 'Ana', 'Sunrise Clinic')).toMatch(/^Hi Ana, it's Hablo\./u);
    for (const language of SUPPORTED_LANGUAGES) {
      expect(callbackOpening(language, success)).toContain('Sunrise Clinic');
      expect(consultOpening(language, undefined, 'Sunrise Clinic')).toContain('Sunrise Clinic');
      expect(failureReport(language, failed('busy')).length).toBeGreaterThan(20);
      expect(smsSummary(language, failed('x'))).toMatch(/^Hablo/u);
    }
  });

  it('texts the result with up to three details, or why it failed', () => {
    expect(smsSummary('es-MX', success)).toBe(
      'Hablo: tu llamada a Sunrise Clinic. Quedó tu cita el martes. (Tuesday 9 AM · SF-1 · Dr. Lee)',
    );
    expect(smsSummary('en-US', { ...success, outcome: { callerSummary: 'Booked.', details: [] } })).toBe(
      'Hablo: your call to Sunrise Clinic. Booked.',
    );
    expect(smsSummary('es-MX', failed('no-answer'))).toContain('nadie contestó');
    expect(smsSummary('pt-BR', failed('voicemail'))).toContain('caixa postal');
    expect(smsSummary('fr-FR', failed('busy'))).toContain('occupée');
    expect(failureReport('en-US', failed('blocked: x'))).toContain('the call could not be completed');
  });

  it('keeps SMS short', () => {
    const long = { ...success, outcome: { callerSummary: 'x'.repeat(700), details: [] } };
    const body = smsSummary('en-US', long);
    expect(body).toHaveLength(600);
    expect(body.endsWith('…')).toBe(true);
  });
});

describe('texts a caller can act on (ADR 0026)', () => {
  const report = {
    targetName: 'la clínica Sunrise',
    outcome: null,
    failure: 'busy',
  };
  it('tells callers whose replies cannot reach Hablo to call instead', () => {
    expect(retrySms('es-MX', report, 'el jueves, 9:39', '+19789515418')).toContain(
      'Para cancelarla o cambiar la hora, llámame al +1 978 951 5418.',
    );
    expect(retrySms('es-MX', report, 'el jueves, 9:39', '+19789515418')).not.toContain('Responde');
    expect(retrySms('en-US', report, 'Thursday', '+19789515418')).toContain('call me at +1 978 951 5418');
    expect(retrySms('es-MX', report, 'el jueves, 9:39')).toContain('Responde CANCELAR');
  });

  it('says how to decide when the other side needs the caller', () => {
    const needs = {
      targetName: 'la clínica Sunrise',
      failure: null,
      outcome: {
        status: 'needs_caller',
        callerSummary: 'La clínica ofreció martes a las 9 y a las 11:30. Necesito que elijas uno.',
        details: [],
      },
    };
    expect(smsSummary('es-MX', needs, '+19789515418')).toBe(
      'Hablo: tu llamada a la clínica Sunrise. La clínica ofreció martes a las 9 y a las 11:30. Necesito que elijas uno. Para decidir, llámame al +1 978 951 5418.',
    );
    const achieved = { ...needs, outcome: { ...needs.outcome, status: 'achieved', callerSummary: 'Listo.' } };
    expect(smsSummary('es-MX', achieved, '+19789515418')).toBe(
      'Hablo: tu llamada a la clínica Sunrise. Listo.',
    );
    expect(displayPhone('+525512345678')).toBe('+525512345678');
  });
});
