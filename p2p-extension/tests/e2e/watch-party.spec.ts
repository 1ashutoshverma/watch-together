/**
 * Full two-person flow in real Chromium:
 * create → invite link → landing page → join → WebRTC connects with cameras OFF →
 * chat over the data channel → camera/mic toggles reach the peer → YouTube sync → leave.
 */
import { expect, test, type Page } from '@playwright/test';
import type { ChildProcess } from 'node:child_process';
import { launchProfile, resetParty, startWorker, type Profile } from './helpers';

let host: Profile;
let guest: Profile;
let worker: ChildProcess;

test.beforeAll(async () => {
  host = await launchProfile('host');
  guest = await launchProfile('guest');
  worker = await startWorker(host.extensionId);
});

test.beforeEach(async () => {
  await resetParty(host);
  await resetParty(guest);
});

test.afterAll(async () => {
  await host?.cleanup();
  await guest?.cleanup();
  worker?.kill('SIGTERM');
});

const panelUrl = (p: Profile) => `chrome-extension://${p.extensionId}/sidepanel.html`;

async function videoState(page: Page) {
  return page.evaluate(() => {
    const v = document.querySelector('video')!;
    return { time: v.currentTime, paused: v.paused };
  });
}

test('two people connect, chat, toggle devices, sync YouTube and leave', async () => {
  // ---- Host creates a room --------------------------------------------------
  const hostPanel = await host.context.newPage();
  await hostPanel.goto(panelUrl(host));
  await hostPanel.getByLabel('Your name').fill('Alex');
  await hostPanel.getByRole('button', { name: 'Start a watch party' }).click();
  const inviteEl = hostPanel.getByTestId('invite-url');
  await expect(inviteEl).toContainText('/join/');
  const inviteUrl = (await inviteEl.textContent())!.trim();
  expect(inviteUrl).toMatch(/^http:\/\/localhost:8787\/join\/[A-Za-z0-9]{16}#token=[A-Za-z0-9_-]{43}$/);

  // ---- Guest opens the invitation link --------------------------------------
  const landing = await guest.context.newPage();
  await landing.goto(inviteUrl);
  await expect(landing.getByRole('heading', { name: /Alex invited you/ })).toBeVisible();
  await landing.getByRole('button', { name: 'Join watch party' }).click();
  // Either the side panel opened, or the page asks for a toolbar click.
  await expect(landing.getByRole('heading', { name: /Joining in the side panel|Click the Watch Party icon/ })).toBeVisible();

  // The toolbar click opens the panel; in tests we open the same page in a tab.
  const guestPanel = await guest.context.newPage();
  await guestPanel.goto(panelUrl(guest));
  await expect(guestPanel.getByRole('heading', { name: /invited to watch together/ })).toBeVisible();
  await guestPanel.getByLabel('Your name').fill('Sam');
  await guestPanel.getByRole('button', { name: 'Join watch party' }).click();

  // ---- WebRTC connects with both cameras and mics off -----------------------
  await expect(hostPanel.getByText('Connected', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(guestPanel.getByText('Connected', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(hostPanel.getByText('Camera off')).toHaveCount(2);
  await expect(guestPanel.getByText('Camera off')).toHaveCount(2);

  // ---- Chat over the data channel ---------------------------------------------
  await hostPanel.getByLabel('Message', { exact: true }).fill('Starting the movie now');
  await hostPanel.keyboard.press('Enter');
  await expect(guestPanel.getByText('Starting the movie now')).toBeVisible();
  await expect(hostPanel.getByTitle('Delivered')).toBeVisible();
  await guestPanel.getByLabel('Message', { exact: true }).fill('Great, I can see it');
  await guestPanel.keyboard.press('Enter');
  await expect(hostPanel.getByText('Great, I can see it')).toBeVisible();

  // ---- Guest turns the camera on after connecting: host receives frames -----
  await guestPanel.getByRole('button', { name: 'Turn camera on' }).click();
  await expect(guestPanel.getByRole('button', { name: 'Turn camera off' })).toBeVisible();
  await expect(hostPanel.getByText('Camera off')).toHaveCount(1); // only the host's own tile
  await expect
    .poll(
      () =>
        hostPanel.evaluate(() => {
          const remote = [...document.querySelectorAll('video')].find((v) => !v.className.includes('-scale-x-100'));
          return remote ? remote.videoWidth : 0;
        }),
      { timeout: 20_000 },
    )
    .toBeGreaterThan(0);

  // Camera off again: placeholder returns, same connection.
  await guestPanel.getByRole('button', { name: 'Turn camera off' }).click();
  await expect(hostPanel.getByText('Camera off')).toHaveCount(2);
  await expect(hostPanel.getByText('Connected', { exact: true })).toBeVisible();

  // ---- Host mic: on → muted is visible to the guest ---------------------------
  await hostPanel.getByRole('button', { name: 'Turn microphone on' }).click();
  await expect(hostPanel.getByRole('button', { name: 'Mute' })).toBeVisible();
  await expect(guestPanel.getByLabel("Alex's microphone is off")).toHaveCount(0);
  await hostPanel.getByRole('button', { name: 'Mute' }).click();
  await expect(guestPanel.getByLabel('Alex is muted')).toBeVisible();
  await hostPanel.getByRole('button', { name: 'Unmute' }).click();
  await expect(guestPanel.getByLabel('Alex is muted')).toHaveCount(0);

  // ---- YouTube sync -------------------------------------------------------------
  const hostYtPromise = host.context.waitForEvent('page');
  await hostPanel.getByRole('button', { name: 'Open YouTube' }).click();
  const hostYt = await hostYtPromise;
  await expect(hostPanel.getByText('Start a video to sync it')).toBeVisible();
  await hostYt.goto('https://www.youtube.com/watch?v=dQw4w9WgXcQ');

  // Guest is told what the host is watching and opens it.
  const watchAlong = guestPanel.getByRole('button', { name: 'Watch along' }).last();
  await expect(watchAlong).toBeVisible({ timeout: 20_000 });
  const pagesBefore = new Set(guest.context.pages());
  await watchAlong.click();
  // The friend's party is bound to the tab where they opened the invitation (if Chrome opened the
  // side panel there), otherwise the video opens in a new tab.
  let found: Page | undefined;
  await expect
    .poll(() => {
      found = guest.context.pages().find((p) => /watch\?v=dQw4w9WgXcQ/.test(p.url()) && (p === landing || !pagesBefore.has(p)));
      return Boolean(found);
    }, { timeout: 20_000 })
    .toBe(true);
  const guestYt = found!;
  if (process.env.E2E_DEBUG) {
    guestYt.on('framenavigated', (f) => f === guestYt.mainFrame() && console.log('[guestYt nav]', f.url()));
    guestYt.on('console', (m) => console.log('[guestYt console]', m.text()));
    guestYt.on('close', () => console.log('[guestYt closed]'));
    guestPanel.on('console', (m) => console.log('[guestPanel console]', m.text()));
  }
  await guestYt.waitForURL(/watch\?v=dQw4w9WgXcQ/);
  // Playwright's request interception can miss the very first navigation of a tab created by
  // an extension (chrome.tabs.create), so reload it through the fake-YouTube route.
  await guestYt.goto(guestYt.url());
  await guestYt.waitForSelector('video', { state: 'attached' });

  // Host presses play (a user action inside the YouTube tab).
  await hostYt.evaluate(() => document.querySelector('video')!.play());
  await expect(guestPanel.getByText('Alex started playing')).toBeVisible();
  await expect.poll(async () => (await videoState(guestYt)).paused, { timeout: 20_000 }).toBe(false);

  // Host seeks: guest jumps to within the drift threshold.
  await hostYt.evaluate(() => {
    document.querySelector('video')!.currentTime = 45;
  });
  await expect
    .poll(
      async () => {
        const [h, g] = await Promise.all([videoState(hostYt), videoState(guestYt)]);
        return Math.abs(h.time - g.time);
      },
      { timeout: 20_000 },
    )
    .toBeLessThan(1);
  expect((await videoState(guestYt)).time).toBeGreaterThan(40);

  // Guest tries to pause in host-only mode: it is reverted.
  await guestYt.evaluate(() => document.querySelector('video')!.pause());
  await expect.poll(async () => (await videoState(guestYt)).paused, { timeout: 10_000 }).toBe(false);

  // Host pauses: guest pauses.
  await hostYt.evaluate(() => document.querySelector('video')!.pause());
  await expect.poll(async () => (await videoState(guestYt)).paused, { timeout: 10_000 }).toBe(true);
  await expect(guestPanel.getByText(/Alex paused at/)).toBeVisible();

  // ---- Host leaves: the room ends for the guest -----------------------------------
  await hostPanel.getByRole('button', { name: 'Leave watch party' }).click();
  await hostPanel.getByRole('button', { name: 'Leave', exact: true }).click();
  await expect(hostPanel.getByRole('heading', { name: 'You left the watch party' })).toBeVisible();
  await expect(guestPanel.getByRole('heading', { name: 'The host ended the watch party' })).toBeVisible();
});

test('an invalid invitation link shows a clear error', async () => {
  const page = await guest.context.newPage();
  await page.goto(`http://localhost:8787/join/AbCdEfGh12345678#token=${'a'.repeat(43)}`);
  await expect(page.getByRole('heading', { name: 'This watch party no longer exists' })).toBeVisible();
  await page.goto('http://localhost:8787/join/AbCdEfGh12345678');
  await expect(page.getByRole('heading', { name: 'This link looks incomplete' })).toBeVisible();
});

test('reloading either side panel resumes the same party and reconnects', async () => {
  const hostPanel = await host.context.newPage();
  await hostPanel.goto(panelUrl(host));
  await hostPanel.getByLabel('Your name').fill('Alex');
  await hostPanel.getByRole('button', { name: 'Start a watch party' }).click();
  await expect(hostPanel.getByTestId('invite-url')).toContainText('/join/');
  const inviteUrl = (await hostPanel.getByTestId('invite-url').textContent())!.trim();

  // Guest joins by pasting the link in the panel (no landing page this time).
  const guestPanel = await guest.context.newPage();
  await guestPanel.goto(panelUrl(guest));
  await guestPanel.getByLabel('Your name').fill('Sam');
  await guestPanel.getByLabel('Invitation link').fill(inviteUrl);
  await guestPanel.getByRole('button', { name: 'Join', exact: true }).click();
  await expect(hostPanel.getByText('Connected', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(guestPanel.getByText('Connected', { exact: true })).toBeVisible({ timeout: 30_000 });

  // Guest reloads: resumes with its session token; the host rebuilds the P2P link.
  await guestPanel.reload();
  await expect(guestPanel.getByText('Connected', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(hostPanel.getByText('Connected', { exact: true })).toBeVisible({ timeout: 30_000 });
  await guestPanel.getByLabel('Message', { exact: true }).fill('back again');
  await guestPanel.keyboard.press('Enter');
  await expect(hostPanel.getByText('back again')).toBeVisible();

  // Host reloads: the room survives (within the grace period) and reconnects.
  await hostPanel.reload();
  await expect(hostPanel.getByText('Connected', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(guestPanel.getByText('Connected', { exact: true })).toBeVisible({ timeout: 30_000 });
  await hostPanel.getByLabel('Message', { exact: true }).fill('host is back');
  await hostPanel.keyboard.press('Enter');
  await expect(guestPanel.getByText('host is back')).toBeVisible();

  // Guest leaves: host goes back to waiting with the invite link available.
  await guestPanel.getByRole('button', { name: 'Leave watch party' }).click();
  await guestPanel.getByRole('button', { name: 'Leave', exact: true }).click();
  await expect(hostPanel.getByText('Sam left the watch party')).toBeVisible();
  await expect(hostPanel.getByText('Your friend left. Send the link again to continue.')).toBeVisible();
  await hostPanel.getByRole('button', { name: 'Leave watch party' }).click();
  await hostPanel.getByRole('button', { name: 'Leave', exact: true }).click();
});

test('syncs a Hotstar title (each person on their own account)', async () => {
  const HOTSTAR = 'https://www.hotstar.com/in/shows/test-show/1971002880/episode-one/1971034971/watch';
  const hostPanel = await host.context.newPage();
  await hostPanel.goto(panelUrl(host));
  await hostPanel.getByLabel('Your name').fill('Alex');
  await hostPanel.getByRole('button', { name: 'Start a watch party' }).click();
  await expect(hostPanel.getByTestId('invite-url')).toContainText('/join/');
  const inviteUrl = (await hostPanel.getByTestId('invite-url').textContent())!.trim();

  const guestPanel = await guest.context.newPage();
  await guestPanel.goto(panelUrl(guest));
  await guestPanel.getByLabel('Your name').fill('Sam');
  await guestPanel.getByLabel('Invitation link').fill(inviteUrl);
  await guestPanel.getByRole('button', { name: 'Join', exact: true }).click();
  await expect(guestPanel.getByText('Connected', { exact: true })).toBeVisible({ timeout: 30_000 });

  // Host opens Hotstar in the active tab: the panel attaches to it automatically.
  const hostTv = await host.context.newPage();
  await hostTv.goto(HOTSTAR);
  await hostTv.waitForSelector('video', { state: 'attached' });
  await expect(hostPanel.getByText('Test Show', { exact: true })).toBeVisible({ timeout: 15_000 });

  const watchAlong = guestPanel.getByRole('button', { name: 'Watch along' }).last();
  await expect(guestPanel.getByText('Alex is watching on Hotstar.')).toBeVisible({ timeout: 20_000 });
  await watchAlong.click();
  // Opens in the tab the friend's party is synced with, or in a new tab.
  let foundTv: Page | undefined;
  await expect
    .poll(() => {
      foundTv = guest.context.pages().find((p) => /hotstar\.com\/in\/shows\/test-show/.test(p.url()));
      return Boolean(foundTv);
    }, { timeout: 20_000 })
    .toBe(true);
  const guestTv = foundTv!;
  await guestTv.goto(guestTv.url()); // route the extension-created tab's first load (see YouTube test)
  await guestTv.waitForSelector('video', { state: 'attached' });

  await hostTv.evaluate(() => document.querySelector('video')!.play());
  await expect.poll(async () => (await videoState(guestTv)).paused, { timeout: 20_000 }).toBe(false);
  await hostTv.evaluate(() => {
    document.querySelector('video')!.currentTime = 30;
  });
  await expect
    .poll(
      async () => {
        const [h, g] = await Promise.all([videoState(hostTv), videoState(guestTv)]);
        return Math.abs(h.time - g.time);
      },
      { timeout: 20_000 },
    )
    .toBeLessThan(1);
  await hostTv.evaluate(() => document.querySelector('video')!.pause());
  await expect.poll(async () => (await videoState(guestTv)).paused, { timeout: 10_000 }).toBe(true);

  await hostPanel.bringToFront();
  await hostPanel.getByRole('button', { name: 'Leave watch party' }).click();
  await hostPanel.getByRole('button', { name: 'Leave', exact: true }).click();
});

test('survives a network drop without anyone rejoining', async () => {
  const hostPanel = await host.context.newPage();
  await hostPanel.goto(panelUrl(host));
  await hostPanel.getByLabel('Your name').fill('Alex');
  await hostPanel.getByRole('button', { name: 'Start a watch party' }).click();
  await expect(hostPanel.getByTestId('invite-url')).toContainText('/join/');
  const inviteUrl = (await hostPanel.getByTestId('invite-url').textContent())!.trim();

  const guestPanel = await guest.context.newPage();
  await guestPanel.goto(panelUrl(guest));
  await guestPanel.getByLabel('Your name').fill('Sam');
  await guestPanel.getByLabel('Invitation link').fill(inviteUrl);
  await guestPanel.getByRole('button', { name: 'Join', exact: true }).click();
  await expect(guestPanel.getByText('Connected', { exact: true })).toBeVisible({ timeout: 30_000 });

  // Guest loses its network for 40 s (longer than the old 30 s limit), then comes back.
  await guest.context.setOffline(true);
  await guestPanel.waitForTimeout(40_000);
  await guest.context.setOffline(false);

  await expect(guestPanel.getByText('Connected', { exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(hostPanel.getByText('Connected', { exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(hostPanel.getByText('Sam lost connection')).toHaveCount(0);
  await guestPanel.getByLabel('Message', { exact: true }).fill('still here');
  await guestPanel.keyboard.press('Enter');
  await expect(hostPanel.getByText('still here')).toBeVisible({ timeout: 15_000 });

  await hostPanel.getByRole('button', { name: 'Leave watch party' }).click();
  await hostPanel.getByRole('button', { name: 'Leave', exact: true }).click();
});

test('a side panel bound to one tab keeps the party in that tab', async () => {
  const HOTSTAR = 'https://www.hotstar.com/in/shows/bound-show/1971002880/episode-one/1971034999/watch';
  // Earlier tests leave tabs open in these profiles, so look tabs up by their exact URL.
  const tabIdOf = async (p: Profile, exactUrl: string) => {
    const helper = await p.context.newPage();
    await helper.goto(`chrome-extension://${p.extensionId}/permissions.html`);
    const id = await helper.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url)?.id, exactUrl);
    await helper.close();
    return id!;
  };

  // Host watches Hotstar in tab T; the panel is bound to T (as when opened from the toolbar there).
  const hostTv = await host.context.newPage();
  await hostTv.goto(HOTSTAR);
  const hostTabId = await tabIdOf(host, HOTSTAR);
  const hostPanel = await host.context.newPage();
  await hostPanel.goto(`${panelUrl(host)}?tab=${hostTabId}`);
  await hostPanel.getByLabel('Your name').fill('Alex');
  await hostPanel.getByRole('button', { name: 'Start a watch party' }).click();
  await expect(hostPanel.getByTestId('invite-url')).toContainText('/join/');
  const inviteUrl = (await hostPanel.getByTestId('invite-url').textContent())!.trim();

  // Guest's panel is bound to its own tab G (here: the YouTube home page).
  const guestTab = await guest.context.newPage();
  await guestTab.goto('https://www.youtube.com/feed/bound-test');
  const guestTabId = await tabIdOf(guest, 'https://www.youtube.com/feed/bound-test');
  const guestPanel = await guest.context.newPage();
  await guestPanel.goto(`${panelUrl(guest)}?tab=${guestTabId}`);
  await guestPanel.getByLabel('Your name').fill('Sam');
  await guestPanel.getByLabel('Invitation link').fill(inviteUrl);
  await guestPanel.getByRole('button', { name: 'Join', exact: true }).click();
  await expect(guestPanel.getByText('Connected', { exact: true })).toBeVisible({ timeout: 30_000 });
  await expect(hostPanel.getByText('Test Show', { exact: true })).toBeVisible({ timeout: 15_000 });

  // Another tab with a supported site becomes active: the host's party must stay on T.
  const distraction = await host.context.newPage();
  await distraction.goto('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  await distraction.bringToFront();
  await hostPanel.waitForTimeout(2500);
  await expect(hostPanel.getByText('Test Show', { exact: true })).toBeVisible();
  await expect(hostPanel.getByText(/Sync this/)).toHaveCount(0);

  // Guest's tab has no video yet: "Watch along" opens the host's title in that same tab.
  const pagesBefore = guest.context.pages().length;
  await hostTv.evaluate(() => document.querySelector('video')!.play());
  const watchAlong = guestPanel.getByRole('button', { name: 'Watch along' }).last();
  await expect(watchAlong).toBeVisible({ timeout: 20_000 });
  await watchAlong.click();
  await guestTab.waitForURL(/hotstar\.com\/in\/shows\/bound-show/, { timeout: 20_000 });
  expect(guest.context.pages().length).toBe(pagesBefore);
  await guestTab.waitForSelector('video', { state: 'attached' });
  await expect.poll(async () => (await videoState(guestTab)).paused, { timeout: 20_000 }).toBe(false);

  await hostPanel.getByRole('button', { name: 'Leave watch party' }).click();
  await hostPanel.getByRole('button', { name: 'Leave', exact: true }).click();
});

test('without a direct connection, chat and sync continue through the server', async () => {
  // A fresh guest profile that can only use an unreachable relay: no direct path is possible.
  const blocked = await launchProfile('blocked-guest');
  try {
    const gp = await blocked.context.newPage();
    await gp.goto(panelUrl(blocked));
    await gp.getByRole('button', { name: 'Settings' }).click();
    await gp.getByLabel('Display name').fill('Sam');
    await gp.getByLabel(/TURN servers/).fill('turn:127.0.0.1:9');
    await gp.getByLabel('TURN username').fill('x');
    await gp.getByLabel('TURN credential').fill('x');
    await gp.getByText('Always relay through TURN').click();
    await gp.getByRole('button', { name: 'Save settings' }).click();

    const hostPanel = await host.context.newPage();
    await hostPanel.goto(panelUrl(host));
    await hostPanel.getByLabel('Your name').fill('Alex');
    await hostPanel.getByRole('button', { name: 'Start a watch party' }).click();
    await expect(hostPanel.getByTestId('invite-url')).toContainText('/join/');
    const inviteUrl = (await hostPanel.getByTestId('invite-url').textContent())!.trim();

    await gp.getByLabel('Invitation link').fill(inviteUrl);
    await gp.getByRole('button', { name: 'Join', exact: true }).click();

    // After the direct attempt times out (~30 s), both sides continue on the server path.
    await expect(gp.getByText('Chat & sync only')).toBeVisible({ timeout: 60_000 });
    await expect(hostPanel.getByText('Chat & sync only')).toBeVisible({ timeout: 60_000 });
    await gp.getByLabel('Message', { exact: true }).fill('hello via fallback');
    await gp.keyboard.press('Enter');
    await expect(hostPanel.getByText('hello via fallback')).toBeVisible();
    await hostPanel.getByLabel('Message', { exact: true }).fill('got it');
    await hostPanel.keyboard.press('Enter');
    await expect(gp.getByText('got it')).toBeVisible();

    // Playback sync also works on this path.
    const ytPromise = host.context.waitForEvent('page');
    await hostPanel.getByRole('button', { name: 'Open YouTube' }).click();
    const hostYt = await ytPromise;
    await hostYt.goto('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    await hostYt.waitForSelector('video', { state: 'attached' });
    await hostYt.evaluate(() => document.querySelector('video')!.play());
    await expect(gp.getByText('Alex started playing')).toBeVisible({ timeout: 20_000 });

    await hostPanel.getByRole('button', { name: 'Leave watch party' }).click();
    await hostPanel.getByRole('button', { name: 'Leave', exact: true }).click();
  } finally {
    await blocked.cleanup();
  }
});
