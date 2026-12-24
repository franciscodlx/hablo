import { defineConfig, devices } from '@playwright/test';

const PORT = 7319;
export const PRESENTER_KEY = 'e2e-presenter-key-123456';
/**
 * `E2E_MODE=demo` (`pnpm e2e:demo`) runs the same suite against a server in `demo` mode, as deployed
 * (ADR 0025): calls by typing must keep working there without placing a single real call. The Twilio
 * account is made up, so any call that tried to leave the server would fail the test.
 */
const DEMO = process.env['E2E_MODE'] === 'demo';

/**
 * End to end against the real app (API + built web) with the simulated phone network, the offline rule
 * brain and an in-memory database: the browser drives a whole mission, including the consult and the
 * callback that ring the page (ADR 0015). Every page is checked with axe.
 */
export default defineConfig({
  testDir: 'e2e',
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env['CI'],
  retries: process.env['CI'] ? 1 : 0,
  reporter: process.env['CI'] ? [['github'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: `http://localhost:${PORT}`,
    locale: 'en-US',
    trace: 'retain-on-failure',
  },
  projects: [
    { name: 'desktop', use: { ...devices['Desktop Chrome'] } },
    { name: 'mobile', use: { ...devices['Pixel 7'] } },
  ],
  webServer: {
    command: 'pnpm --filter @hablo/web build && pnpm --filter @hablo/api exec tsx src/main/server.ts',
    url: `http://localhost:${PORT}/healthz`,
    reuseExistingServer: false,
    timeout: 120_000,
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      NODE_ENV: 'test',
      PORT: String(PORT),
      PUBLIC_BASE_URL: `http://localhost:${PORT}`,
      TWILIO_AUTH_TOKEN: 'e2e-auth-token',
      TWILIO_SIGNATURE: 'enforce',
      LLM_PROVIDER: 'rules',
      OUTBOUND_MODE: DEMO ? 'demo' : 'simulated',
      ...(DEMO
        ? {
            TWILIO_ACCOUNT_SID: `AC${'0'.repeat(32)}`,
            TWILIO_PHONE_NUMBER: '+15005550006',
            DEMO_RECEPTIONIST_NUMBER: '+15005550007',
          }
        : {}),
      DATABASE_PATH: ':memory:',
      WEB_DIST: '../web/dist',
      PRESENTER_KEY,
      MAX_CONCURRENT_CALLS: '20',
      // Every test starts its calls from the same machine.
      WEB_CALLS_PER_IP: '20',
      // The demo clinic's busy line is tried again within seconds (ADR 0021): long enough to call Hablo
      // back about it first (ADR 0022).
      RETRY_BUSY_SECONDS: '8',
      RETRY_POLL_SECONDS: '1',
      LOG_LEVEL: 'error',
    },
  },
});
