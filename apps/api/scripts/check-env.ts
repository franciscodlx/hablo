/**
 * `deploy/deploy.sh --sync-env` runs this on YOUR .env before copying it to the server (ADR 0024): the
 * production container refuses unsafe settings at boot, and a refused .env means the public site is
 * down until someone notices. Prints only the names of what is wrong. Exits 1 if the server would refuse.
 */
import { productionEnvProblems } from './lib/env-check.js';

const problems = productionEnvProblems(process.env);
if (problems.length > 0) {
  console.error('✗ This .env would not boot in production, so it was not copied:');
  for (const problem of problems) console.error(`  - ${problem}`);
  console.error(
    '  Fix it (LIVE_SECRET: openssl rand -hex 32; PRESENTER_KEY: openssl rand -hex 16) and deploy again.',
  );
  process.exit(1);
}
console.log('✓ .env passes the production checks');
