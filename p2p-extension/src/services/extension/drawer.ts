/**
 * The slide-out drawer on the movie page (content-script side).
 *
 * A tab button always sits on the right edge while a party runs; clicking it slides the drawer in
 * over the video and clicking again slides it out. The drawer's content is overlay.html (an
 * extension page in an iframe) that talks to the side panel, where the call lives.
 *
 * Full screen: Chrome only draws content over a full-screen element if it is inside that element.
 * So the host (a manual popover, i.e. in the top layer) is moved into the full-screen element with
 * moveBefore(), which keeps the iframe alive, and re-shown so it sits on top. When a site puts the
 * bare <video> in full screen (it cannot hold children), full screen is switched to the video's
 * parent and the video is stretched to fill the screen. On exit the host moves back to <html>.
 */
import { drawerStateSchema, type DrawerState } from './overlay-protocol';

const DRAWER_WIDTH = 'min(360px, 92vw)';
const FS_VIDEO_ATTR = 'data-watch-party-fullscreen';
/** Elements that cannot show children: full screen moves to their parent instead. */
const REPLACED = new Set(['VIDEO', 'IFRAME', 'CANVAS', 'IMG', 'EMBED', 'OBJECT']);

/** Page style for a video whose full screen was moved to its parent: fill the screen as before. */
const PAGE_CSS = `[${FS_VIDEO_ATTR}] {
  position: fixed !important; inset: 0 !important; width: 100vw !important; height: 100vh !important;
  max-width: none !important; max-height: none !important; margin: 0 !important; transform: none !important;
  object-fit: contain !important; background: #000 !important; z-index: 2147483646 !important;
}`;
const OPEN_KEY = 'drawerOpen';

const HOST_CSS = [
  'all: initial',
  'display: block',
  'position: fixed',
  'inset: 0 0 0 auto',
  'width: 0',
  'height: 100%',
  'margin: 0',
  'padding: 0',
  'border: 0',
  'background: transparent',
  'overflow: visible',
  'z-index: 2147483647',
  'pointer-events: none',
]
  .map((rule) => `${rule} !important;`)
  .join('');

const SHADOW_CSS = `
:host { all: initial; }
.wrap {
  --w: ${DRAWER_WIDTH};
  position: fixed; top: 0; right: 0; bottom: 0; width: var(--w);
  transform: translateX(var(--w));
  transition: transform 260ms cubic-bezier(.2, .8, .2, 1);
  font-family: system-ui, -apple-system, 'Segoe UI', sans-serif;
}
.wrap.open { transform: translateX(0); }
.panel {
  position: absolute; inset: 0; pointer-events: auto;
  background: #15111d; border-left: 1px solid rgba(255,255,255,.08);
  box-shadow: -12px 0 40px rgba(0,0,0,.45);
  visibility: hidden; transition: visibility 0s linear 260ms;
}
.wrap.open .panel { visibility: visible; transition: none; }
iframe { display: block; width: 100%; height: 100%; border: 0; background: #15111d; color-scheme: dark; }
.tab {
  all: unset; box-sizing: border-box; pointer-events: auto; cursor: pointer;
  position: absolute; top: 50%; left: -34px; transform: translateY(-50%);
  width: 34px; height: 76px; border-radius: 12px 0 0 12px;
  display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px;
  background: rgba(21,17,29,.86); border: 1px solid rgba(255,255,255,.1); border-right: 0;
  box-shadow: -4px 0 18px rgba(0,0,0,.35);
  opacity: .6; transition: opacity 150ms ease, background 150ms ease;
}
.tab:hover, .tab:focus-visible, .wrap.open .tab { opacity: 1; background: rgba(31,26,43,.96); }
.tab:focus-visible { outline: 2px solid #f4b740; outline-offset: 2px; }
.chev { transition: transform 260ms ease; }
.wrap.open .chev { transform: rotate(180deg); }
.badge {
  position: absolute; top: -7px; left: -7px; min-width: 18px; height: 18px; padding: 0 5px;
  box-sizing: border-box; border-radius: 9px; background: #f4b740; color: #15111d;
  font: 700 11px/18px system-ui, sans-serif; text-align: center; display: none;
}
.badge.show { display: block; }
@media (prefers-reduced-motion: reduce) { .wrap, .chev { transition: none; } }
`;

const LOGO = `<svg width="18" height="18" viewBox="0 0 26 26" aria-hidden="true"><rect width="26" height="26" rx="8" fill="#f4b740"/><path d="M10 8.2v9.6a.7.7 0 0 0 1.07.6l7.6-4.8a.7.7 0 0 0 0-1.2l-7.6-4.8A.7.7 0 0 0 10 8.2Z" fill="#15111d"/></svg>`;
const CHEVRON = `<svg class="chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#f3eff8" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 6-6 6 6 6"/></svg>`;

export interface DrawerHandle {
  destroy(): void;
}

export function mountDrawer(): DrawerHandle {
  const extensionOrigin = new URL(chrome.runtime.getURL('/')).origin;
  const host = document.createElement('watch-party-drawer');
  host.setAttribute('popover', 'manual');
  host.style.cssText = HOST_CSS;
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>${SHADOW_CSS}</style>
    <div class="wrap">
      <div class="panel"></div>
      <button class="tab" type="button" aria-label="Show Watch Party" title="Watch Party: show or hide">
        ${LOGO}${CHEVRON}<span class="badge" aria-hidden="true"></span>
      </button>
    </div>`;
  const wrap = root.querySelector('.wrap') as HTMLDivElement;
  const panel = root.querySelector('.panel') as HTMLDivElement;
  const tab = root.querySelector('.tab') as HTMLButtonElement;
  const badge = root.querySelector('.badge') as HTMLSpanElement;

  let enabled = false;
  let open = false;
  let iframe: HTMLIFrameElement | null = null;
  let peerMessages = 0;
  let seen: number | null = null;

  // Keep clicks and keys on the drawer from reaching the site's player shortcuts.
  for (const type of ['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup', 'dblclick', 'keydown', 'keyup', 'wheel']) {
    wrap.addEventListener(type, (e) => e.stopPropagation());
  }

  const tellOverlay = () => {
    iframe?.contentWindow?.postMessage({ wpDrawer: open ? 'open' : 'closed' }, extensionOrigin);
  };

  const render = () => {
    wrap.classList.toggle('open', open);
    tab.setAttribute('aria-label', open ? 'Hide Watch Party' : 'Show Watch Party');
    tab.setAttribute('aria-expanded', String(open));
    if (open) seen = peerMessages;
    const unread = open || seen === null ? 0 : Math.max(0, peerMessages - seen);
    badge.textContent = unread > 9 ? '9+' : String(unread);
    badge.classList.toggle('show', unread > 0);
    tellOverlay();
  };

  const setOpen = (next: boolean) => {
    open = next;
    render();
    void chrome.storage.local.set({ [OPEN_KEY]: next }).catch(() => {});
  };

  tab.addEventListener('click', () => {
    setOpen(!open);
    tab.blur(); // so Space goes back to the video, not this button
  });

  let pageStyle: HTMLStyleElement | null = null;
  let stretched: Element | null = null;

  /** Moves the host without reloading its iframe (falls back to a plain move on old Chrome). */
  const moveInto = (parent: Element) => {
    if (host.parentNode === parent) return;
    const p = parent as Element & { moveBefore?: (node: Node, child: Node | null) => void };
    if (host.isConnected && typeof p.moveBefore === 'function') {
      try {
        p.moveBefore(host, null);
        return;
      } catch {
        /* different document or not connected: plain move below */
      }
    }
    parent.append(host);
  };

  const unstretch = () => {
    stretched?.removeAttribute(FS_VIDEO_ATTR);
    stretched = null;
  };

  /** Puts the host where it is drawn on top: inside the full-screen element, or in <html>. */
  let switching = false;
  const place = () => {
    if (!enabled || switching) return;
    const fs = document.fullscreenElement;
    const parent = fs?.parentElement;
    const activation = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
    if (fs && parent && REPLACED.has(fs.tagName) && activation?.isActive !== false) {
      // A bare <video> in full screen cannot hold the drawer: while the user's click still counts,
      // leave full screen and enter it again on the video's parent, with the video stretched to
      // fill the screen. (Switching without leaving would keep the video stacked underneath.)
      if (!pageStyle) {
        pageStyle = document.createElement('style');
        pageStyle.textContent = PAGE_CSS;
        (document.head ?? document.documentElement).append(pageStyle);
      }
      unstretch();
      stretched = fs;
      fs.setAttribute(FS_VIDEO_ATTR, '');
      switching = true;
      void document
        .exitFullscreen()
        .then(() => parent.requestFullscreen())
        .catch(() => unstretch())
        .finally(() => {
          switching = false;
          place();
        });
      return;
    }
    if (!fs) unstretch();
    else if (stretched && !fs.contains(stretched)) unstretch();
    moveInto(fs ?? document.documentElement);
    raise();
  };

  /** Re-show the popover so it is the newest entry in the top layer. */
  const raise = () => {
    if (!enabled) return;
    try {
      if (host.matches(':popover-open')) host.hidePopover();
      host.showPopover();
    } catch {
      /* not connected */
    }
  };

  const enable = () => {
    if (enabled) return;
    enabled = true;
    if (!iframe) {
      iframe = document.createElement('iframe');
      iframe.src = chrome.runtime.getURL('/overlay.html');
      iframe.title = 'Watch Party';
      iframe.allow = 'autoplay';
      iframe.addEventListener('load', tellOverlay);
      panel.append(iframe);
    }
    (document.fullscreenElement ?? document.documentElement).append(host);
    place();
    void chrome.storage.local.get(OPEN_KEY).then(
      (v) => {
        open = v[OPEN_KEY] === true;
        render();
      },
      () => render(),
    );
  };

  const disable = () => {
    if (!enabled) return;
    enabled = false;
    open = false;
    seen = null;
    iframe?.remove(); // closes the overlay's connection to the side panel
    iframe = null;
    try {
      host.hidePopover();
    } catch {
      /* not shown */
    }
    host.remove();
    unstretch();
  };

  const apply = (state: DrawerState) => {
    peerMessages = state.peerMessages;
    if (state.enabled) {
      if (seen === null || seen > peerMessages) seen = peerMessages; // old messages are not "new"
      enable();
      render();
    } else {
      disable();
    }
  };

  const onMessage = (message: unknown, sender: chrome.runtime.MessageSender) => {
    if (sender.id !== chrome.runtime.id) return;
    const parsed = drawerStateSchema.safeParse(message);
    if (parsed.success) apply(parsed.data);
  };
  chrome.runtime.onMessage.addListener(onMessage);

  // Some sites rebuild the page: put the drawer back if it was removed.
  const keepAlive = setInterval(() => {
    if (enabled && !host.isConnected) {
      document.documentElement.append(host);
      place();
    }
  }, 2000);

  document.addEventListener('fullscreenchange', place, true);

  // After a page load, ask the side panel whether a party runs in this tab.
  chrome.runtime.sendMessage({ type: 'WP_DRAWER_HELLO' }).then(
    (reply: unknown) => {
      const parsed = drawerStateSchema.safeParse(reply);
      if (parsed.success) apply(parsed.data);
    },
    () => {
      /* side panel not open */
    },
  );

  return {
    destroy() {
      chrome.runtime.onMessage.removeListener(onMessage);
      clearInterval(keepAlive);
      document.removeEventListener('fullscreenchange', place, true);
      disable();
      pageStyle?.remove();
    },
  };
}
