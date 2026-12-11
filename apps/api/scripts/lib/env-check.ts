import { ConfigError, loadConfig } from '../../src/main/config.js';

/**
 * What `deploy/compose.yaml` fixes for the homelab deployment: it wins over the .env there, so a .env is
 * checked with these on top, exactly as the container will read it.
 */
export const DEPLOYMENT_FIXED: Readonly<Record<string, string>> = {
  NODE_ENV: 'production',
  PORT: '7310',
  DATABASE_PATH: '/data/hablo.db',
  WEB_DIST: '/app/apps/web/dist',
  PUBLIC_BASE_URL: 'https://hablo.franciscodlx.dev',
  TWILIO_SIGNATURE: 'enforce',
  TRUST_PROXY: 'loopback, uniquelocal',
  DRAIN_SECONDS: '50',
};

/**
 * Why the production container would refuse to boot with this .env (ADR 0016, 0024), or nothing.
 * Problems name settings, never their values.
 */
export function productionEnvProblems(env: NodeJS.ProcessEnv): readonly string[] {
  try {
    loadConfig({ ...env, ...DEPLOYMENT_FIXED });
    return [];
  } catch (error) {
    if (error instanceof ConfigError) return error.problems;
    throw error;
  }
}
