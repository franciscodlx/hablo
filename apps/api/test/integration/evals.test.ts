import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { loadCases, markdown, runEvals, speaks } from '../../scripts/lib/evals.js';
import { RuleLanguageModel } from '../../src/infrastructure/llm/rule-language-model.js';

describe('eval gate (ADR 0020)', () => {
  it('passes every case with the rule brain: outcomes, disclosure, languages, barge-in, latency', async () => {
    const report = await runEvals({
      cases: loadCases(join(import.meta.dirname, '../../evals/cases.json')),
      model: new RuleLanguageModel(10),
      label: 'rules (gate)',
      concurrency: 6,
    });
    const failed = report.cases.flatMap((result) =>
      result.checks
        .filter((check) => !check.pass)
        .map((check) => `${result.id} · ${check.name}: ${check.detail}`),
    );
    expect(failed).toEqual([]);
    expect(report.summary.interruptions).toBeGreaterThan(0);
    expect(report.summary.leakedTokens).toBe(0);
    // Local rule brain: the budget is the server's own overhead, far below a voice turn's.
    expect(report.summary.firstTokenP95Ms).toBeLessThan(250);
    expect(markdown(report)).toContain('| es-booking | pass |');
  }, 120_000);
});

describe('speaks', () => {
  it('tells the supported languages apart by their common words', () => {
    expect(speaks('Hola, te llamo para confirmar tu cita de la semana', 'es-MX')).toBe(true);
    expect(speaks('Hola, te llamo para confirmar tu cita de la semana', 'en-US')).toBe(false);
    expect(speaks("Hi, I'm calling on behalf of Ana to book a check-up", 'en-US')).toBe(true);
    expect(speaks('Bonjour, je vous appelle pour une réservation', 'fr-FR')).toBe(true);
    expect(speaks('Okay', 'es-MX')).toBe(true); // too short to judge
  });
});
