/**
 * Smoke test against the DEPLOYED Worker. Uses the current dist build (must be built with
 * WXT_SIGNALING_URL=<LIVE_URL>). Run: LIVE_URL=https://… npx playwright test live
 */
import { expect, test } from '@playwright/test';
import { launchProfile, type Profile } from './helpers';

const LIVE_URL = process.env.LIVE_URL;
test.skip(!LIVE_URL, 'set LIVE_URL to the deployed Worker URL');

let host: Profile;
let guest: Profile;
test.beforeAll(async () => {
  host = await launchProfile('live-host');
  guest = await launchProfile('live-guest');
});
test.afterAll(async () => {
  await host?.cleanup();
  await guest?.cleanup();
});

test('two browsers connect through the deployed signaling service', async () => {
  const hp = await host.context.newPage();
  await hp.goto(`chrome-extension://${host.extensionId}/sidepanel.html`);
  await hp.getByLabel('Your name').fill('Alex');
  await hp.getByRole('button', { name: 'Start a watch party' }).click();
  await expect(hp.getByTestId('invite-url')).toContainText('/join/', { timeout: 30_000 });
  const invite = (await hp.getByTestId('invite-url').textContent())!.trim();
  expect(invite.startsWith(`${LIVE_URL}/join/`)).toBe(true);
  await expect(hp.getByText(/Test build: this link points to this computer/)).toHaveCount(0);

  const landing = await guest.context.newPage();
  await landing.goto(invite);
  await expect(landing.getByRole('heading', { name: /Alex invited you/ })).toBeVisible();
  await landing.getByRole('button', { name: 'Join watch party' }).click();
  await expect(landing.getByRole('heading', { name: /Joining in the side panel|Click the Watch Party icon/ })).toBeVisible();

  const gp = await guest.context.newPage();
  await gp.goto(`chrome-extension://${guest.extensionId}/sidepanel.html`);
  await gp.getByLabel('Your name').fill('Sam');
  await gp.getByRole('button', { name: 'Join watch party' }).click();

  await expect(hp.getByText('Connected', { exact: true })).toBeVisible({ timeout: 45_000 });
  await expect(gp.getByText('Connected', { exact: true })).toBeVisible({ timeout: 45_000 });

  await hp.getByLabel('Message', { exact: true }).fill('Hello from the live test');
  await hp.keyboard.press('Enter');
  await expect(gp.getByText('Hello from the live test')).toBeVisible();

  await gp.getByRole('button', { name: 'Turn camera on' }).click();
  await expect
    .poll(
      () =>
        hp.evaluate(() => {
          const v = [...document.querySelectorAll('video')].find((x) => !x.className.includes('-scale-x-100'));
          return v ? v.videoWidth : 0;
        }),
      { timeout: 20_000 },
    )
    .toBeGreaterThan(0);

  await hp.getByRole('button', { name: 'Leave watch party' }).click();
  await hp.getByRole('button', { name: 'Leave', exact: true }).click();
  await expect(gp.getByRole('heading', { name: 'The host ended the watch party' })).toBeVisible();
});
