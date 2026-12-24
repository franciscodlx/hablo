/**
 * Runs Hablo's evals (ADR 0020) and writes a report to evals/reports/.
 *
 *   pnpm eval                 # offline rule brain, streaming like a model: free, deterministic (CI gate)
 *   pnpm eval --model=muse    # Muse for every agent (Hablo, the clinic, the caller's callbacks): costs tokens
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { RuleLanguageModel } from '../src/infrastructure/llm/rule-language-model.js';
import { loadCases, markdown, runEvals } from './lib/evals.js';

const here = dirname(fileURLToPath(import.meta.url));
const muse = process.argv.includes('--model=muse');
const only = process.argv.find((arg) => arg.startsWith('--case='))?.slice('--case='.length);

if (muse && (process.env['MUSE_API_KEY'] ?? '') === '') {
  console.error('--model=muse needs MUSE_API_KEY in .env');
  process.exit(1);
}

const cases = loadCases(join(here, '../evals/cases.json')).filter(
  (item) => only === undefined || item.id === only,
);
const report = await runEvals({
  cases,
  label: muse ? `muse (${process.env['MUSE_MODEL'] ?? 'muse-spark-1.3'})` : 'rules',
  ...(muse
    ? { env: { LLM_PROVIDER: 'muse', MUSE_API_KEY: process.env['MUSE_API_KEY'] } }
    : { model: new RuleLanguageModel(20) }),
  onCase: (result) => {
    console.log(`${result.pass ? '✓' : '✗'} ${result.id}`);
    for (const check of result.checks.filter((item) => !item.pass))
      console.log(`    ${check.name}: ${check.detail}`);
  },
});

const table = markdown(report);
console.log(`\n${table}`);
const reports = join(here, '../evals/reports');
mkdirSync(reports, { recursive: true });
const stamp = report.at.replace(/[:.]/gu, '-');
const name = `${stamp}-${muse ? 'muse' : 'rules'}`;
writeFileSync(join(reports, `${name}.json`), `${JSON.stringify(report, null, 2)}\n`);
const failures = report.cases
  .filter((result) => !result.pass)
  .map(
    (result) =>
      `\n## ${result.id}\n\nMission: ${result.finalMission ?? '?'}\n\n${(result.transcript ?? []).map((line) => `- ${line}`).join('\n')}\n`,
  )
  .join('');
writeFileSync(join(reports, `${name}.md`), table + failures);
console.log(`report: evals/reports/${name}.md`);
process.exit(report.summary.passedCases === report.summary.cases ? 0 : 1);
