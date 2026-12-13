/**
 * Closing the side panel is "minimise": the call, chat and playback sync keep running (they live in
 * an offscreen document) until someone presses Leave. Reopening the panel shows the same party.
 *
 * SHOTS_DIR=<folder> saves screenshots of each step.
 */
import { expect, test, type Page } from '@playwright/test';
import type { ChildProcess } from 'node:child_process';
import { launchProfile, startWorker, type Profile } from './helpers';

let host: Profile;
let guest: Profile;
let worker: ChildProcess;

test.beforeAll(async () => {
  host = await launchProfile('host');
  guest = await launchProfile('guest');
  worker = await startWorker(host.extensionId);
});

test.afterAll(async () => {
  await host?.cleanup();
  await guest?.cleanup();
  worker?.kill('SIGTERM');
});

const panelUrl = (p: Profile) => `chrome-extension://${p.extensionId}/sidepanel.html`;
const HOTSTAR = 'https://www.hotstar.com/in/shows/minimise-show/1971002880/episode-one/1971034999/watch';

async function tabIdOf(p: Profile, exactUrl: string): Promise<number> {
  const helper = await p.context.newPage();
  await helper.goto(`chrome-extension://${p.extensionId}/permissions.html`);
  const id = await helper.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url)?.id, exactUrl);
  await helper.close();
  return id!;
}

async function openPanel(p: Profile, tabId: number): Promise<Page> {
  const panel = await p.context.newPage();
  await panel.setViewportSize({ width: 400, height: 820 });
  await panel.goto(`${panelUrl(p)}?tab=${tabId}`);
  return panel;
}

async function shot(page: Page, name: string) {
  if (!process.env.SHOTS_DIR) return;
  await page.bringToFront();
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${process.env.SHOTS_DIR}/${name}.png` });
}

const videoState = (page: Page) =>
  page.evaluate(() => {
    const v = document.querySelector('video')!;
    return { time: v.currentTime, paused: v.paused };
  });

const remoteVideoWidth = (panel: Page) =>
  panel.evaluate(() => {
    const remote = [...document.querySelectorAll('video')].find((v) => !v.className.includes('-scale-x-100'));
    return remote ? remote.videoWidth : 0;
  });

test('closing the side panel keeps the call, chat and sync running', async () => {
  // Host watches in tab T with the panel bound to T.
  const hostTv = await host.context.newPage();
  await hostTv.goto(HOTSTAR);
  const hostTabId = await tabIdOf(host, HOTSTAR);
  let hostPanel = await openPanel(host, hostTabId);
  await hostPanel.getByLabel('Your name').fill('Alex');
  await hostPanel.getByRole('button', { name: 'Start a watch party' }).click();
  await expect(hostPanel.getByTestId('invite-url')).toContainText('/join/');
  const inviteUrl = (await hostPanel.getByTestId('invite-url').textContent())!.trim();

  // Guest joins from their own tab G.
  const guestTab = await guest.context.newPage();
  await guestTab.goto('https://www.youtube.com/feed/minimise-test');
  const guestTabId = await tabIdOf(guest, 'https://www.youtube.com/feed/minimise-test');
  const guestPanel = await openPanel(guest, guestTabId);
  await guestPanel.getByLabel('Your name').fill('Sam');
  await guestPanel.getByLabel('Invitation link').fill(inviteUrl);
  await guestPanel.getByRole('button', { name: 'Join', exact: true }).click();
  await expect(hostPanel.getByText('Connected', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(guestPanel.getByText('Connected', { exact: true })).toBeVisible({ timeout: 30_000 });

  // Both cameras on, then the guest watches along in tab G.
  await hostPanel.getByRole('button', { name: 'Turn camera on' }).click();
  await guestPanel.getByRole('button', { name: 'Turn camera on' }).click();
  await expect.poll(() => remoteVideoWidth(hostPanel), { timeout: 20_000 }).toBeGreaterThan(0);
  await hostTv.evaluate(() => document.querySelector('video')!.play());
  const watchAlong = guestPanel.getByRole('button', { name: 'Watch along' }).last();
  await expect(watchAlong).toBeVisible({ timeout: 20_000 });
  await watchAlong.click();
  await guestTab.waitForURL(/hotstar\.com\/in\/shows\/minimise-show/, { timeout: 20_000 });
  await guestTab.waitForSelector('video', { state: 'attached' });
  await expect.poll(async () => (await videoState(guestTab)).paused, { timeout: 20_000 }).toBe(false);
  await shot(hostPanel, '1-host-panel-open');
  await shot(guestPanel, '2-guest-panel-open');

  // ---- Host closes (minimises) the side panel -------------------------------------------
  await hostPanel.close();
  await guestPanel.waitForTimeout(5000);
  await expect(guestPanel.getByText('Connected', { exact: true })).toBeVisible();
  await expect(guestPanel.getByText(/left the watch party|Reconnecting/)).toHaveCount(0);
  // The host's camera still reaches the guest.
  expect(await remoteVideoWidth(guestPanel)).toBeGreaterThan(0);
  await shot(guestPanel, '3-guest-while-host-panel-closed');

  // Sync still works with the host's panel closed: pause and seek in the movie tab.
  await hostTv.evaluate(() => {
    const v = document.querySelector('video')!;
    v.currentTime = 30;
  });
  await expect
    .poll(async () => Math.abs((await videoState(guestTab)).time - (await videoState(hostTv)).time), { timeout: 20_000 })
    .toBeLessThan(1.5);
  await hostTv.evaluate(() => document.querySelector('video')!.pause());
  await expect.poll(async () => (await videoState(guestTab)).paused, { timeout: 15_000 }).toBe(true);
  await expect(guestPanel.getByText(/Alex paused at/)).toBeVisible();

  // Chat sent while the host's panel is closed.
  await guestPanel.getByLabel('Message', { exact: true }).fill('Did you minimise?');
  await guestPanel.keyboard.press('Enter');
  await expect(guestPanel.getByTitle('Delivered').last()).toBeVisible();

  // ---- Host opens the panel again: same party, message waiting, video back ---------------
  hostPanel = await openPanel(host, hostTabId);
  await expect(hostPanel.getByText('Connected', { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(hostPanel.getByText('Did you minimise?')).toBeVisible();
  await expect.poll(() => remoteVideoWidth(hostPanel), { timeout: 20_000 }).toBeGreaterThan(0);
  await expect(hostPanel.getByRole('button', { name: 'Turn camera off' })).toBeVisible();
  await shot(hostPanel, '4-host-panel-reopened');

  // Only Leave ends it.
  await hostPanel.getByRole('button', { name: 'Leave watch party' }).click();
  await hostPanel.getByRole('button', { name: 'Leave', exact: true }).click();
  await expect(guestPanel.getByRole('heading', { name: 'The host ended the watch party' })).toBeVisible();
});
