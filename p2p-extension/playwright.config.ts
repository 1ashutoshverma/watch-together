import { defineConfig } from '@playwright/test';

/**
 * End-to-end tests: two real Chromium profiles with the built extension, the real
 * signaling Worker in workerd (`wrangler dev`), fake camera/microphone devices and a
 * locally routed stand-in for youtube.com. Run `npm run build` first.
 */
export default defineConfig({
  testDir: 'tests/e2e',
  timeout: 120_000,
  expect: { timeout: 20_000 },
  workers: 1,
  reporter: [['list']],
  use: { trace: 'retain-on-failure' },
});
