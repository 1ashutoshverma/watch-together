/** Captures side panel screenshots for visual review / docs. Run with SCREENSHOTS=1. */
import { expect, test } from '@playwright/test';
import type { ChildProcess } from 'node:child_process';
import { launchProfile, startWorker, type Profile } from './helpers';

test.skip(!process.env.SCREENSHOTS, 'set SCREENSHOTS=1 to capture screenshots');

let host: Profile;
let guest: Profile;
let worker: ChildProcess;
const OUT = 'docs/screenshots';
const size = { width: 400, height: 860 };

test.beforeAll(async () => {
  host = await launchProfile('shots-host');
  guest = await launchProfile('shots-guest');
  worker = await startWorker(host.extensionId);
});
test.afterAll(async () => {
  await host?.cleanup();
  await guest?.cleanup();
  worker?.kill('SIGTERM');
});

test('capture', async () => {
  const hp = await host.context.newPage();
  await hp.setViewportSize(size);
  await hp.goto(`chrome-extension://${host.extensionId}/sidepanel.html`);
  await hp.getByLabel('Your name').fill('Alex');
  await hp.screenshot({ path: `${OUT}/01-home.png` });
  await hp.getByRole('button', { name: 'Start a watch party' }).click();
  await expect(hp.getByTestId('invite-url')).toContainText('/join/');
  await hp.screenshot({ path: `${OUT}/02-invite.png` });
  const invite = (await hp.getByTestId('invite-url').textContent())!.trim();

  const landing = await guest.context.newPage();
  await landing.setViewportSize({ width: 900, height: 700 });
  await landing.goto(invite);
  await expect(landing.getByRole('heading', { name: /invited you/ })).toBeVisible();
  await landing.screenshot({ path: `${OUT}/03-landing.png` });

  const gp = await guest.context.newPage();
  await gp.setViewportSize(size);
  await gp.goto(`chrome-extension://${guest.extensionId}/sidepanel.html`);
  await gp.getByLabel('Your name').fill('Sam');
  await gp.getByLabel('Invitation link').fill(invite);
  await gp.getByRole('button', { name: 'Join', exact: true }).click();
  await expect(gp.getByText('Connected', { exact: true })).toBeVisible({ timeout: 30_000 });
  await gp.getByRole('button', { name: 'Turn camera on' }).click();
  await hp.getByLabel('Message', { exact: true }).fill('Starting the movie now');
  await hp.keyboard.press('Enter');
  await gp.getByLabel('Message', { exact: true }).fill('Great, I can see it');
  await gp.keyboard.press('Enter');
  await hp.getByRole('button', { name: 'Turn microphone on' }).click();
  await hp.getByRole('button', { name: 'Mute' }).click();
  const yt = host.context.waitForEvent('page');
  await hp.getByRole('button', { name: 'Open YouTube' }).click();
  const ytPage = await yt;
  await ytPage.goto('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  await ytPage.evaluate(() => document.querySelector('video')!.play());
  await hp.waitForTimeout(3000);
  await hp.bringToFront();
  await hp.screenshot({ path: `${OUT}/04-room-host.png` });
  await gp.bringToFront();
  await gp.waitForTimeout(1000);
  await gp.screenshot({ path: `${OUT}/05-room-guest.png` });
});
