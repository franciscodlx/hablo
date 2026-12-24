import { describe, expect, it } from 'vitest';

import { INTERRUPTED_MARKER, Transcript, truncateToHeard } from '../../../src/domain/conversation.js';
import {
  guessLanguageFromNumber,
  isSupportedLanguage,
  languageName,
  matchLanguage,
  SUPPORTED_LANGUAGES,
} from '../../../src/domain/language.js';
import { LatencyWindow, percentile } from '../../../src/domain/latency.js';
import {
  cancelMission,
  confirmMission,
  draftMission,
  type MissionDraft,
  MissionError,
  reviseMission,
  validateDraft,
} from '../../../src/domain/mission.js';
import { isE164, maskPhone, normalizePhone } from '../../../src/domain/phone.js';
import { phrasesFor, saysGoodbye } from '../../../src/domain/phrases.js';
import { receptionistPrompt } from '../../../src/application/receptionist.js';

describe('language', () => {
  it('maps recognizer tags to the closest supported language', () => {
    expect(matchLanguage('es-MX')).toBe('es-MX');
    expect(matchLanguage('es-ES')).toBe('es-MX');
    expect(matchLanguage('es')).toBe('es-MX');
    expect(matchLanguage('pt-PT')).toBe('pt-BR');
    expect(matchLanguage('en_GB')).toBe('en-US');
    expect(matchLanguage('ja-JP')).toBeNull();
  });

  it('guesses the greeting language from the calling code', () => {
    expect(guessLanguageFromNumber('+525512345678')).toBe('es-MX');
    expect(guessLanguageFromNumber('+5511999998888')).toBe('pt-BR');
    expect(guessLanguageFromNumber('+33612345678')).toBe('fr-FR');
    expect(guessLanguageFromNumber('+14155550134')).toBe('en-US');
    expect(guessLanguageFromNumber('anonymous')).toBe('en-US');
  });

  it('names every supported language and has every fixed phrase in it', () => {
    for (const code of SUPPORTED_LANGUAGES) {
      expect(isSupportedLanguage(code)).toBe(true);
      expect(languageName(code)).not.toBe('');
      expect(Object.values(phrasesFor(code)).every((line) => line.length > 10)).toBe(true);
    }
    expect(isSupportedLanguage('de-DE')).toBe(false);
  });
});

describe('phone', () => {
  it('accepts only full international numbers', () => {
    expect(normalizePhone('+1 (415) 555-0134')).toBe('+14155550134');
    expect(normalizePhone('+52 55 1234 5678')).toBe('+525512345678');
    expect(normalizePhone('4155550134')).toBeNull();
    expect(normalizePhone('+0123')).toBeNull();
    expect(isE164('+14155550134')).toBe(true);
  });

  it('masks numbers for logs', () => {
    expect(maskPhone('+14155550134')).toBe('+14•••••0134');
    expect(maskPhone('+1234')).toBe('+1234');
  });
});

describe('truncateToHeard', () => {
  const spoken = 'Your appointment is on Tuesday at 4 PM, and the address is 12 Main Street.';

  it('cuts the reply right after the last heard word', () => {
    expect(truncateToHeard(spoken, 'Your appointment is on Tuesday at')).toBe(
      'Your appointment is on Tuesday at',
    );
  });

  it('ignores case and punctuation differences introduced by TTS', () => {
    expect(truncateToHeard(spoken, 'your appointment is on tuesday at 4 pm and')).toBe(
      'Your appointment is on Tuesday at 4 PM, and',
    );
  });

  it('trusts the heard text when it cannot be located', () => {
    expect(truncateToHeard(spoken, 'Tu cita es el martes')).toBe('Tu cita es el martes');
  });

  it('returns nothing when nothing was heard', () => {
    expect(truncateToHeard(spoken, '  ')).toBe('');
  });
});

describe('Transcript', () => {
  it('marks the last spoken reply as interrupted, skipping tool-only replies', () => {
    const transcript = new Transcript();
    transcript.addUser('hi');
    transcript.addAssistant('Sure, I will call them on Tuesday morning.');
    transcript.addAssistant('', [{ id: 'c1', name: 'end_call', arguments: {} }]);
    expect(transcript.markLastAssistantInterrupted('Sure, I will call')).toBe(true);
    expect(transcript.messages[1]).toMatchObject({
      text: `Sure, I will call ${INTERRUPTED_MARKER}`,
      interrupted: true,
    });
  });

  it('keeps a marker when the caller heard nothing', () => {
    const transcript = new Transcript();
    transcript.addAssistant('Hello there');
    transcript.markLastAssistantInterrupted('');
    expect(transcript.messages[0]).toMatchObject({ text: INTERRUPTED_MARKER });
  });

  it('does nothing without an assistant reply', () => {
    const transcript = new Transcript();
    transcript.addUser('hello');
    expect(transcript.markLastAssistantInterrupted('x')).toBe(false);
  });
});

describe('mission', () => {
  const draft: MissionDraft = {
    targetName: " Dr. Lee's clinic ",
    targetPhone: '+14155550134',
    targetLanguage: 'en-US',
    goal: 'Book a check-up next week, mornings only',
    facts: ['Patient name: Ana Ruiz'],
    limits: ['Do not share insurance details'],
  };
  const base = {
    id: 'ms_1',
    callSid: 'CA1',
    requesterPhone: '+525512345678',
    requesterLanguage: 'es-MX' as const,
    now: new Date('2026-12-10T18:00:00Z'),
  };

  it('drafts, confirms once and cancels', () => {
    const mission = draftMission({ ...base, draft });
    expect(mission).toMatchObject({ status: 'draft', targetName: "Dr. Lee's clinic", confirmedAt: null });
    const confirmed = confirmMission(mission, new Date('2026-12-10T18:01:00Z'));
    expect(confirmed).toMatchObject({ status: 'confirmed', confirmedAt: '2026-12-10T18:01:00.000Z' });
    expect(confirmMission(confirmed, new Date())).toBe(confirmed);
    expect(cancelMission(confirmed).status).toBe('cancelled');
    expect(() => confirmMission(cancelMission(mission), new Date())).toThrow(MissionError);
  });

  it('explains every problem of an invalid draft', () => {
    const problems = validateDraft({
      ...draft,
      targetName: ' ',
      targetPhone: '555',
      goal: 'x',
      facts: Array.from({ length: 11 }, () => 'a'),
    });
    expect(problems).toHaveLength(4);
    expect(() => draftMission({ ...base, draft: { ...draft, targetPhone: '555' } })).toThrow(/targetPhone/u);
    expect(validateDraft({ ...draft, goal: 'g'.repeat(301) })).toEqual([
      'each text must be at most 300 characters',
    ]);
  });

  it('revises only drafts', () => {
    const mission = draftMission({ ...base, draft });
    expect(reviseMission(mission, { ...draft, goal: 'Cancel my appointment' }).goal).toBe(
      'Cancel my appointment',
    );
    expect(() => reviseMission(confirmMission(mission, new Date()), draft)).toThrow(/confirmed/u);
    expect(() => reviseMission(mission, { ...draft, targetPhone: 'x' })).toThrow(MissionError);
  });
});

describe('latency', () => {
  it('computes nearest-rank percentiles', () => {
    expect(percentile([], 50)).toBeNull();
    expect(percentile([5, 1, 3, 2, 4], 50)).toBe(3);
    expect(percentile([5, 1, 3, 2, 4], 95)).toBe(5);
  });

  it('keeps a sliding window of rounded samples', () => {
    const window = new LatencyWindow(2);
    window.record({ firstTokenMs: 100.4, turnMs: 900 });
    window.record({ firstTokenMs: null, turnMs: 1000 });
    window.record({ firstTokenMs: 300, turnMs: 1100 });
    expect(window.summary()).toEqual({
      turns: 2,
      firstTokenP50Ms: 100,
      firstTokenP95Ms: 300,
      turnP50Ms: 1000,
      turnP95Ms: 1100,
      interruptions: 0,
    });
  });
});

describe('saysGoodbye', () => {
  it('spots a closing farewell in any of the four languages, never a question', () => {
    for (const reply of [
      'Gracias, Amado. Adiós.',
      'Listo, te llamo con el resultado. ¡Hasta luego!',
      'Thanks for calling. Goodbye.',
      'Perfect, bye!',
      'Obrigado. Tchau.',
      'Merci, au revoir.',
    ])
      expect(saysGoodbye(reply), reply).toBe(true);
    for (const reply of [
      '',
      '¿Hago la llamada?',
      'Adiós no, todavía falta la hora. ¿A qué hora te queda?',
      'I will call the clinic now and call you back.',
      'Goodbye? Is there anything else?',
    ])
      expect(saysGoodbye(reply), reply).toBe(false);
  });
});

describe('the demo clinic speaks English (ADR 0026)', () => {
  it('Maya answers only in English, and the intake takes the language from the number', () => {
    expect(receptionistPrompt(new Date('2026-12-10T18:00:00Z'))).toContain('you speak only English');
    expect(receptionistPrompt(new Date('2026-12-10T18:00:00Z'))).not.toContain('language the caller uses');
  });
});
