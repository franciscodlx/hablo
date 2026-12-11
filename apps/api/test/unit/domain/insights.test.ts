import { describe, expect, it } from 'vitest';

import { summarizeMissions } from '../../../src/domain/insights.js';
import { LatencyWindow } from '../../../src/domain/latency.js';
import { draftMission, type Mission } from '../../../src/domain/mission.js';

const base = draftMission({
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
  now: new Date('2026-12-10T18:00:00Z'),
});

const ended = (overrides: Partial<Mission>): Mission => ({ ...base, attempts: 1, ...overrides });

describe('summarizeMissions (ADR 0020)', () => {
  it('counts outcomes, success, language pairs, failures and consults, without personal data', () => {
    const insights = summarizeMissions([
      ended({
        status: 'completed',
        outcome: { status: 'achieved', summary: 's', callerSummary: 'c', details: [] },
        consults: [{ question: 'DOB?', answer: '1960', status: 'answered', askedAt: 'x' }],
        rememberCaller: true,
      }),
      ended({ status: 'failed', failure: 'busy' }),
      ended({ status: 'failed', failure: 'blocked: country not allowed', attempts: 0 }),
      ended({ status: 'failed', failure: 'busy', requesterLanguage: 'en-US', attempts: 3 }),
      ended({ status: 'scheduled', failure: 'no-answer', nextAttemptAt: '2026-12-11T17:00:00Z' }),
      { ...base },
    ]);
    expect(insights).toEqual({
      missions: 6,
      byStatus: { draft: 1, confirmed: 0, scheduled: 1, calling: 0, completed: 1, failed: 3, cancelled: 0 },
      outcomes: { achieved: 1, partial: 0, not_achieved: 0, needs_caller: 0 },
      successRate: 0.25,
      languagePairs: [
        { pair: 'es-MX → en-US', count: 3 },
        { pair: 'en-US → en-US', count: 1 },
      ],
      failures: [
        { reason: 'busy', count: 2 },
        { reason: 'blocked', count: 1 },
      ],
      consults: { asked: 1, answered: 1 },
      remembered: 1,
      retries: { retried: 1, reachedLater: 0, waiting: 1 },
    });
    expect(JSON.stringify(insights)).not.toContain('+52');
    expect(summarizeMissions([]).successRate).toBeNull();
  });

  it('counts barge-ins next to the latencies', () => {
    const window = new LatencyWindow();
    window.recordInterruption();
    window.recordInterruption();
    expect(window.summary().interruptions).toBe(2);
  });
});
