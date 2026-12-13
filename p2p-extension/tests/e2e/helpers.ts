import { chromium, type BrowserContext, type Route } from '@playwright/test';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const ROOT = path.resolve(__dirname, '..', '..');
export const EXTENSION_PATH = path.join(ROOT, 'dist', 'chrome-mv3');
const VIDEO = readFileSync(path.join(__dirname, 'fixtures', 'test-video.webm'));

export interface Profile {
  context: BrowserContext;
  extensionId: string;
  cleanup: () => Promise<void>;
}

export async function launchProfile(name: string): Promise<Profile> {
  const dir = mkdtempSync(path.join(tmpdir(), `wp-e2e-${name}-`));
  const context = await chromium.launchPersistentContext(dir, {
    channel: 'chromium',
    headless: process.env.HEADED ? false : true,
    args: [
      `--disable-extensions-except=${EXTENSION_PATH}`,
      `--load-extension=${EXTENSION_PATH}`,
      '--use-fake-device-for-media-stream',
      '--use-fake-ui-for-media-stream',
      '--autoplay-policy=no-user-gesture-required',
    ],
  });
  await context.route('https://www.youtube.com/**', fakeYouTube);
  await context.route('https://www.hotstar.com/**', fakeHotstar);
  let [worker] = context.serviceWorkers();
  if (!worker) worker = await context.waitForEvent('serviceworker');
  const extensionId = new URL(worker.url()).host;
  return {
    context,
    extensionId,
    cleanup: async () => {
      await context.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** Stand-in for a Hotstar watch page: just a large <video>. */
async function fakeHotstar(route: Route) {
  const url = new URL(route.request().url());
  if (url.pathname === '/test-video.webm') return fakeYouTube(route);
  return route.fulfill({
    status: 200,
    contentType: 'text/html',
    body: `<!doctype html><title>Test Show - Hotstar</title>
      <video src="/test-video.webm" preload="auto" muted style="width:640px;height:360px"></video>`,
  });
}

/** Minimal stand-in for youtube.com: the content script only needs #movie_player and a <video>. */
async function fakeYouTube(route: Route) {
  const url = new URL(route.request().url());
  if (url.pathname === '/test-video.webm') {
    const range = route.request().headers()['range'];
    if (range) {
      const m = /bytes=(\d+)-(\d*)/.exec(range)!;
      const start = Number(m[1]);
      const end = m[2] ? Number(m[2]) : VIDEO.length - 1;
      return route.fulfill({
        status: 206,
        headers: {
          'Content-Type': 'video/webm',
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${VIDEO.length}`,
          'Content-Length': String(end - start + 1),
        },
        body: VIDEO.subarray(start, end + 1),
      });
    }
    return route.fulfill({
      status: 200,
      headers: { 'Content-Type': 'video/webm', 'Accept-Ranges': 'bytes' },
      body: VIDEO,
    });
  }
  const videoId = url.searchParams.get('v');
  const body = videoId
    ? `<!doctype html><title>Test Video ${videoId} - YouTube</title>
       <div id="movie_player"><video class="html5-main-video" src="/test-video.webm" preload="auto" muted></video></div>`
    : `<!doctype html><title>YouTube</title><p>Home</p>`;
  return route.fulfill({ status: 200, contentType: 'text/html', body });
}

export function startWorker(extensionId: string, port = 8787): Promise<ChildProcess> {
  const proc = spawn(
    'npx',
    [
      'wrangler', 'dev',
      '--config', 'cloudflare/wrangler.jsonc',
      '--port', String(port),
      '--ip', '127.0.0.1',
      '--var', `ALLOWED_ORIGINS:chrome-extension://${extensionId}`,
      '--var', `EXTENSION_ID:${extensionId}`,
      '--show-interactive-dev-session=false',
    ],
    { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' } },
  );
  return new Promise((resolve, reject) => {
    let log = '';
    proc.stdout?.on('data', (d) => (log += d));
    proc.stderr?.on('data', (d) => (log += d));
    const deadline = Date.now() + 60_000;
    const poll = async () => {
      try {
        const res = await fetch(`http://localhost:${port}/healthz`);
        if (res.ok) return resolve(proc);
      } catch {
        /* not up */
      }
      if (Date.now() > deadline) {
        proc.kill();
        return reject(new Error(`wrangler dev did not start:\n${log.slice(-2000)}`));
      }
      setTimeout(poll, 300);
    };
    void poll();
  });
}

/**
 * The party lives in the extension's offscreen document and outlives side panels, so tests that
 * share a profile start each test from a clean slate: no party, nothing remembered.
 */
export async function resetParty(profile: Profile): Promise<void> {
  const [worker] = profile.context.serviceWorkers();
  if (!worker) return;
  await worker.evaluate(async () => {
    await chrome.offscreen.closeDocument().catch(() => {});
    await chrome.storage.session.clear();
  });
  for (const page of profile.context.pages()) {
    if (page.url().includes('/sidepanel.html')) await page.close();
  }
}
