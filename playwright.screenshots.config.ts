import { defineConfig } from '@playwright/test';

import base from './playwright.config';

/**
 * Regenerates docs/screenshots/ (README and the Devpost gallery) with `pnpm screenshots`: the same server
 * as the E2E (simulated phone network, rule brain), at a fixed desktop size.
 */
export default defineConfig({
  ...base,
  testDir: 'e2e-screenshots',
  projects: [{ name: 'gallery', use: { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 } }],
  reporter: 'list',
});
