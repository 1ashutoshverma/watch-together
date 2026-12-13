/**
 * Slide-out drawer over the movie page: always-visible tab, slides in and out, mirrors the call and
 * chat from the side panel, and stays on top when the video goes full screen.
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
const HOTSTAR = 'https://www.hotstar.com/in/shows/drawer-show/1971002880/episode-one/1971034999/watch';

async function tabIdOf(p: Profile, exactUrl: string): Promise<number> {
  const helper = await p.context.newPage();
  await helper.goto(`chrome-extension://${p.extensionId}/permissions.html`);
  const id = await helper.evaluate(async (url) => (await chrome.tabs.query({})).find((t) => t.url === url)?.id, exactUrl);
  await helper.close();
  return id!;
}

/** Where the drawer is on the page, seen from the page itself. */
async function drawerState(page: Page) {
  return page.evaluate(() => {
    const el = document.querySelector('watch-party-drawer');
    if (!el) return { mounted: false, popover: false, open: false, onTop: false, badge: '' };
    const wrap = el.shadowRoot!.querySelector('.wrap')!;
    const tab = el.shadowRoot!.querySelector('.tab')!.getBoundingClientRect();
    const hit = document.elementFromPoint(tab.left + tab.width / 2, tab.top + tab.height / 2);
    const badge = el.shadowRoot!.querySelector('.badge')!;
    return {
      mounted: true,
      popover: el.matches(':popover-open'),
      open: wrap.classList.contains('open'),
      onTop: hit === el,
      badge: badge.classList.contains('show') ? badge.textContent : '',
    };
  });
}

test('drawer slides in and out over the movie, mirrors call and chat, and stays on top in full screen', async () => {
  // Host watches "Hotstar" in tab T, side panel bound to T.
  const movie = await host.context.newPage();
  await movie.goto(HOTSTAR);
  const movieTabId = await tabIdOf(host, HOTSTAR);
  const hostPanel = await host.context.newPage();
  await hostPanel.goto(`${panelUrl(host)}?tab=${movieTabId}`);

  // No party yet: no drawer.
  await movie.waitForTimeout(1000);
  expect((await drawerState(movie)).mounted).toBe(false);

  await hostPanel.getByLabel('Your name').fill('Alex');
  await hostPanel.getByRole('button', { name: 'Start a watch party' }).click();
  await expect(hostPanel.getByTestId('invite-url')).toContainText('/join/');
  const inviteUrl = (await hostPanel.getByTestId('invite-url').textContent())!.trim();

  // Party started: the tab button appears on the right edge, drawer closed.
  await expect.poll(async () => (await drawerState(movie)).mounted, { timeout: 15_000 }).toBe(true);
  expect(await drawerState(movie)).toMatchObject({ popover: true, open: false, onTop: true });

  const guestTab = await guest.context.newPage();
  await guestTab.goto('https://www.youtube.com/feed/drawer-test');
  const guestTabId = await tabIdOf(guest, 'https://www.youtube.com/feed/drawer-test');
  const guestPanel = await guest.context.newPage();
  await guestPanel.goto(`${panelUrl(guest)}?tab=${guestTabId}`);
  await guestPanel.getByLabel('Your name').fill('Sam');
  await guestPanel.getByLabel('Invitation link').fill(inviteUrl);
  await guestPanel.getByRole('button', { name: 'Join', exact: true }).click();
  await expect(hostPanel.getByText('Connected', { exact: true })).toBeVisible({ timeout: 30_000 });

  // A message while the drawer is closed: unread badge on the tab.
  await guestPanel.getByLabel('Message', { exact: true }).fill('Popcorn ready?');
  await guestPanel.keyboard.press('Enter');
  await expect(hostPanel.getByText('Popcorn ready?')).toBeVisible();
  await expect.poll(async () => (await drawerState(movie)).badge).toBe('1');

  // Slide in.
  await movie.getByRole('button', { name: 'Show Watch Party' }).click();
  await expect.poll(async () => (await drawerState(movie)).open).toBe(true);
  expect((await drawerState(movie)).badge).toBe('');
  const drawer = movie.frameLocator('watch-party-drawer iframe');
  await expect(drawer.getByText('Connected', { exact: true })).toBeVisible({ timeout: 15_000 });
  await expect(drawer.getByText('Popcorn ready?')).toBeVisible();

  // Chat from the drawer reaches the friend.
  await drawer.getByLabel('Message', { exact: true }).fill('Yes, starting now');
  await drawer.getByLabel('Message', { exact: true }).press('Enter');
  await expect(guestPanel.getByText('Yes, starting now')).toBeVisible();

  // Friend turns the camera on: the drawer shows live video (loopback from the side panel).
  await guestPanel.getByRole('button', { name: 'Turn camera on' }).click();
  await expect
    .poll(
      () =>
        drawer.locator('video').first().evaluate((v: HTMLVideoElement) => v.videoWidth),
      { timeout: 20_000 },
    )
    .toBeGreaterThan(0);

  // Mic from the drawer is the same call: the friend sees it.
  await drawer.getByRole('button', { name: 'Turn microphone on' }).click();
  await expect(drawer.getByRole('button', { name: 'Mute' })).toBeVisible();
  await expect(hostPanel.getByRole('button', { name: 'Mute' })).toBeVisible();

  // Slide out.
  await movie.getByRole('button', { name: 'Hide Watch Party' }).click();
  await expect.poll(async () => (await drawerState(movie)).open).toBe(false);

  // Full screen: the tab is still on top and still works.
  await movie.bringToFront();
  await movie.evaluate(() => {
    const b = document.createElement('button');
    b.textContent = 'Go full screen';
    b.onclick = () =>
      document
        .querySelector('video')!
        .requestFullscreen()
        .catch((e) => console.log('fullscreen failed', e.message));
    document.body.append(b);
  });
  const overlayFrame = () => movie.frames().find((f) => f.url().includes('/overlay.html'))!;
  await overlayFrame().evaluate(() => ((window as unknown as { marker: number }).marker = 42));
  await movie.getByRole('button', { name: 'Go full screen' }).click();
  await expect.poll(() => movie.evaluate(() => Boolean(document.fullscreenElement))).toBe(true);
  await expect.poll(async () => (await drawerState(movie)).onTop).toBe(true);
  await movie.getByRole('button', { name: 'Show Watch Party' }).click();
  await expect.poll(async () => (await drawerState(movie)).open).toBe(true);
  await expect(drawer.getByText('Yes, starting now')).toBeVisible();
  expect(await movie.evaluate(() => Boolean(document.fullscreenElement))).toBe(true);
  // The movie still fills the screen under the drawer.
  expect(await movie.evaluate(() => document.elementFromPoint(200, 300)?.tagName)).toBe('VIDEO');
  // Moved into the full-screen element without reloading (the call link survived).
  expect(await overlayFrame().evaluate(() => (window as unknown as { marker?: number }).marker)).toBe(42);

  // Sites like YouTube and Netflix put a player box (not the bare video) in full screen: the drawer
  // moves inside it. Here on the friend's side, whose drawer is in their own tab.
  await guestTab.bringToFront();
  await expect.poll(async () => (await drawerState(guestTab)).mounted, { timeout: 15_000 }).toBe(true);
  await guestTab.evaluate(() => {
    const box = document.createElement('div');
    box.id = 'player-box';
    box.style.cssText = 'width:400px;height:300px;background:#123;overflow:hidden;transform:translateZ(0)';
    const b = document.createElement('button');
    b.textContent = 'Player full screen';
    b.onclick = () => void box.requestFullscreen();
    document.body.append(box, b);
  });
  await guestTab.getByRole('button', { name: 'Player full screen' }).click();
  await expect.poll(() => guestTab.evaluate(() => document.fullscreenElement?.id)).toBe('player-box');
  await expect.poll(async () => (await drawerState(guestTab)).onTop).toBe(true);
  expect(await guestTab.evaluate(() => document.querySelector('watch-party-drawer')!.parentElement!.id)).toBe('player-box');
  await guestTab.getByRole('button', { name: /Show Watch Party|Hide Watch Party/ }).click();
  await expect(guestTab.frameLocator('watch-party-drawer iframe').getByText('Yes, starting now')).toBeVisible();
  await guestTab.evaluate(() => document.exitFullscreen());
  await expect.poll(() => guestTab.evaluate(() => document.querySelector('watch-party-drawer')!.parentElement!.tagName)).toBe('HTML');
  await movie.bringToFront();

  // Party ends: the drawer goes away.
  await movie.evaluate(() => document.exitFullscreen());
  await hostPanel.getByRole('button', { name: 'Leave watch party' }).click();
  await hostPanel.getByRole('button', { name: 'Leave', exact: true }).click();
  await expect.poll(async () => (await drawerState(movie)).mounted, { timeout: 15_000 }).toBe(false);
});
