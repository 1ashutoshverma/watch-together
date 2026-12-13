/**
 * Content-script side of the player bridge (shared by every supported site). Exposes the page's
 * player to the Watch Party side panel over a runtime Port. Only playback position/state is sent,
 * and only to our own extension.
 */
import type { Html5VideoAdapter } from '../../adapters/base-adapter';
import { anySiteForUrl, sameSite, shareableUrl } from '../../adapters/sites';
import { PLAYER_PORT_NAME, panelToPlayerSchema, type PlayerToPanel } from './messages';
import { CONNECT_ME_MESSAGE } from '../offscreen/chrome-shim';

interface ContentContext {
  onInvalidated(cb: () => void): void;
}

export function runPlayerHost(
  ctx: ContentContext,
  adapter: Html5VideoAdapter,
  options: { onlyWithVideo?: boolean } = {},
): void {
  adapter.start();
  const ports = new Set<chrome.runtime.Port>();

  const broadcast = (message: PlayerToPanel) => {
    for (const port of ports) {
      try {
        port.postMessage(message);
      } catch {
        ports.delete(port);
      }
    }
  };

  adapter.subscribe((event) => broadcast({ type: 'event', event }));

  const stateTimer = setInterval(() => {
    if (ports.size) broadcast({ type: 'state', snapshot: adapter.getPlaybackState() });
  }, 1000);

  const onConnect = (port: chrome.runtime.Port) => {
    if (port.name !== PLAYER_PORT_NAME || port.sender?.id !== chrome.runtime.id) return;
    // Generic sites inject into every frame; only the frame that holds the video answers.
    if (options.onlyWithVideo && !adapter.getPlaybackState()) return;
    serve(port);
  };

  // The call runs in an offscreen document, which cannot open a Port to a tab: it asks us (through
  // the background worker) to connect to it instead.
  const onRuntimeMessage = (message: unknown, sender: chrome.runtime.MessageSender, sendResponse: (r: unknown) => void) => {
    const m = message as { type?: string; name?: string; nonce?: string };
    if (sender.id !== chrome.runtime.id || m?.type !== CONNECT_ME_MESSAGE || m.name !== PLAYER_PORT_NAME) return false;
    if (typeof m.nonce !== 'string' || !/^[\w-]{8,64}$/.test(m.nonce)) return false;
    if (options.onlyWithVideo && !adapter.getPlaybackState()) return false;
    serve(chrome.runtime.connect({ name: `${PLAYER_PORT_NAME}#${m.nonce}` }));
    sendResponse({ ok: true });
    return false;
  };
  chrome.runtime.onMessage.addListener(onRuntimeMessage);

  const serve = (port: chrome.runtime.Port) => {
    ports.add(port);
    port.postMessage({ type: 'hello', snapshot: adapter.getPlaybackState() } satisfies PlayerToPanel);
    port.onMessage.addListener((raw: unknown) => {
      const parsed = panelToPlayerSchema.safeParse(raw);
      if (!parsed.success) return;
      const msg = parsed.data;
      switch (msg.type) {
        case 'play':
          Promise.resolve(adapter.play()).catch(() =>
            port.postMessage({ type: 'command-error', code: 'PLAY_BLOCKED' } satisfies PlayerToPanel),
          );
          break;
        case 'pause':
          adapter.pause();
          break;
        case 'seek':
          adapter.seekTo(msg.time);
          break;
        case 'rate':
          adapter.setPlaybackRate(msg.rate);
          break;
        case 'navigate': {
          // Only to a sanitized URL on the same streaming site as this tab.
          const target = shareableUrl(msg.url);
          const here = anySiteForUrl(window.location.href);
          if (!target || !here || !sameSite(target, window.location.href)) return;
          const t = Number(new URL(msg.url).searchParams.get('t')?.replace(/s$/, '') ?? 0);
          const withTime = here.platform === 'youtube' && t > 0 ? `${target}&t=${Math.floor(t)}s` : target;
          window.location.assign(withTime);
          break;
        }
        case 'get-state':
          port.postMessage({ type: 'state', snapshot: adapter.getPlaybackState() } satisfies PlayerToPanel);
          break;
      }
    });
    port.onDisconnect.addListener(() => ports.delete(port));
  };
  chrome.runtime.onConnect.addListener(onConnect);

  // Let an open side panel know this tab (re)loaded so it can reconnect.
  chrome.runtime.sendMessage({ type: 'WP_PLAYER_READY' }).catch(() => {
    /* side panel not open */
  });

  ctx.onInvalidated(() => {
    clearInterval(stateTimer);
    chrome.runtime.onConnect.removeListener(onConnect);
    chrome.runtime.onMessage.removeListener(onRuntimeMessage);
    adapter.destroy();
  });
}
