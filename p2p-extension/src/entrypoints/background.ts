import { defineBackground } from 'wxt/utils/define-background';
import { SIGNALING_URL } from '../config';
import { externalMessageSchema } from '../services/extension/messages';
import { savePendingInvite } from '../services/extension/storage';

/** storage.session key the side panel writes while a party is running: the tab it is bound to. */
export const PARTY_TAB_KEY = 'partyTabId';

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
