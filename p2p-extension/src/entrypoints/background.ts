import { defineBackground } from 'wxt/utils/define-background';
import { SIGNALING_URL } from '../config';
import { externalMessageSchema } from '../services/extension/messages';
import { savePendingInvite } from '../services/extension/storage';
import {
  API_MESSAGE,
  EVENT_MESSAGE,
  FORWARDED_METHODS,
  type ForwardedEvent,
} from '../services/offscreen/chrome-shim';
import { ENSURE_SESSION_MESSAGE } from '../services/offscreen/view-protocol';

/** storage.session key written while a party is running: the tab it is bound to. */
export const PARTY_TAB_KEY = 'partyTabId';
const OFFSCREEN_PATH = 'offscreen.html';

/**
 * The call lives in an offscreen document, so closing the side panel only hides it: the call,
 * chat and sync keep running until you press Leave. Offscreen documents get no other extension
 * API than chrome.runtime, so this worker runs their tabs/storage calls and forwards tab events.
 */
async function ensureOffscreen(): Promise<void> {
  if (await chrome.offscreen.hasDocument().catch(() => false)) return;
  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_PATH,
      reasons: [chrome.offscreen.Reason.WEB_RTC, chrome.offscreen.Reason.USER_MEDIA, chrome.offscreen.Reason.AUDIO_PLAYBACK],
      justification: 'Keeps the watch party call, chat and playback sync running while the side panel is closed.',
    });
  } catch (err) {
    // Two callers raced: the document exists now.
    if (!(await chrome.offscreen.hasDocument().catch(() => false))) throw err;
  }
}

function forwardEvent(name: ForwardedEvent) {
  return (...args: unknown[]) => {
    chrome.runtime.sendMessage({ type: EVENT_MESSAGE, name, args }).catch(() => {
      /* no offscreen document */
    });
  };
}

async function runForwarded(method: string, args: unknown[]): Promise<unknown> {
  if (!(FORWARDED_METHODS as readonly string[]).includes(method)) throw new Error(`Not allowed: ${method}`);
  const path = method.split('.');
  let owner: unknown = chrome;
  for (const key of path.slice(0, -1)) owner = (owner as Record<string, unknown>)[key];
  const fn = (owner as Record<string, ((...a: unknown[]) => unknown) | undefined>)[path.at(-1)!];
  if (typeof fn !== 'function') throw new Error(`Not available: ${method}`);
  return await fn.apply(owner, args);
}

/**
 * Service worker. Deliberately stateless (MV3 workers are suspended when idle):
 * - opens the side panel bound to ONE tab (the tab where you watch), not the whole window,
 * - accepts invitations from the landing page (externally_connectable) and hands them to the
 *   side panel through chrome.storage.session.
 * Long-lived connections (WebSocket, WebRTC) live in the side panel, which stays alive while you
 * look at other tabs.
 */
export default defineBackground(() => {
  const landingOrigin = new URL(SIGNALING_URL).origin;
  const offscreenUrl = chrome.runtime.getURL(`/${OFFSCREEN_PATH}`);
  const sidePanelUrl = chrome.runtime.getURL('/sidepanel.html');

  chrome.tabs.onRemoved.addListener(forwardEvent('tabs.onRemoved'));
  chrome.tabs.onUpdated.addListener(forwardEvent('tabs.onUpdated'));
  chrome.tabs.onActivated.addListener(forwardEvent('tabs.onActivated'));
  chrome.windows.onFocusChanged.addListener(forwardEvent('windows.onFocusChanged'));
  chrome.storage.onChanged.addListener(forwardEvent('storage.onChanged'));

  chrome.runtime.onMessage.addListener((raw, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id) return false;
    const message = raw as { type?: string; method?: string; args?: unknown[] };
    if (message?.type === API_MESSAGE && sender.url?.startsWith(offscreenUrl)) {
      runForwarded(String(message.method), Array.isArray(message.args) ? message.args : []).then(
        (value) => sendResponse({ ok: true, value }),
        (err: unknown) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }),
      );
      return true;
    }
    if (message?.type === ENSURE_SESSION_MESSAGE && sender.url?.startsWith(sidePanelUrl)) {
      ensureOffscreen().then(
        () => sendResponse({ ok: true }),
        (err: unknown) => sendResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }),
      );
      return true;
    }
    return false;
  });

  // Kept in memory so the click handler can open the panel synchronously (user-gesture rule).
  let partyTabId: number | null = null;
  void chrome.storage.session.get(PARTY_TAB_KEY).then((v) => {
    partyTabId = typeof v[PARTY_TAB_KEY] === 'number' ? v[PARTY_TAB_KEY] : null;
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && PARTY_TAB_KEY in changes) {
      const v = changes[PARTY_TAB_KEY]?.newValue;
      partyTabId = typeof v === 'number' ? v : null;
    }
  });

  const setup = () => {
    // We open the panel ourselves, per tab.
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
  };
  chrome.runtime.onInstalled.addListener(setup);
  chrome.runtime.onStartup.addListener(setup);

  /** Enables the panel for one tab and opens it. Must be called synchronously from a gesture. */
  const openForTab = (tabId: number): Promise<boolean> => {
    void chrome.sidePanel.setOptions({ tabId, path: `sidepanel.html?tab=${tabId}`, enabled: true });
    try {
      return chrome.sidePanel.open({ tabId }).then(
        () => true,
        () => false,
      );
    } catch {
      return Promise.resolve(false);
    }
  };

  chrome.action.onClicked.addListener((tab) => {
    if (tab.id === undefined) return;
    void chrome.action.setBadgeText({ text: '' });
    // A party is running in another tab: go there instead of starting a second panel.
    if (partyTabId !== null && partyTabId !== tab.id) {
      const target = partyTabId;
      void chrome.sidePanel.open({ tabId: target }).catch(() => {});
      chrome.tabs.update(target, { active: true }).then(
        (t) => {
          if (t?.windowId !== undefined) void chrome.windows.update(t.windowId, { focused: true });
        },
        () => {
          // The party tab is gone: forget it and open here.
          partyTabId = null;
          void chrome.storage.session.remove(PARTY_TAB_KEY);
          void openForTab(tab.id!);
        },
      );
      return;
    }
    void openForTab(tab.id);
  });

  chrome.tabs.onRemoved.addListener((tabId) => {
    if (tabId === partyTabId) {
      partyTabId = null;
      void chrome.storage.session.remove(PARTY_TAB_KEY);
    }
  });

  chrome.runtime.onMessageExternal.addListener((raw, sender, sendResponse) => {
    // Only our own landing page may talk to the extension.
    if (sender.origin !== landingOrigin) {
      sendResponse({ ok: false, error: 'Origin not allowed' });
      return false;
    }
    const parsed = externalMessageSchema.safeParse(raw);
    if (!parsed.success) {
      sendResponse({ ok: false, error: 'Invalid message' });
      return false;
    }
    const message = parsed.data;
    if (message.type === 'WP_PING') {
      sendResponse({ installed: true, version: chrome.runtime.getManifest().version });
      return false;
    }

    // WP_JOIN: open the panel bound to the invitation tab (the friend then watches in that tab).
    // sidePanel.open() must run inside the user-gesture window, before any await.
    const tabId = sender.tab?.id;
    const openPromise = tabId !== undefined && partyTabId === null ? openForTab(tabId) : Promise.resolve(false);
    void (async () => {
      await savePendingInvite({ roomId: message.roomId, token: message.token });
      const opened = await openPromise;
      if (!opened) {
        await chrome.action.setBadgeBackgroundColor({ color: '#f4b740' });
        await chrome.action.setBadgeText({ text: 'JOIN' });
      }
      sendResponse({ ok: true, opened });
    })();
    return true; // async response
  });
});
