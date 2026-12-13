/**
 * Side-panel side of the connection to a tab's player bridge (content script).
 * Implements the SyncEngine's PlayerControl on top of a chrome.runtime Port, and keeps track of
 * the tab the user is looking at so the panel can offer to sync it.
 */
import type { PlaybackEvent, PlaybackSnapshot } from '../../types/playback';
import type { PlayerControl } from '../synchronization/sync-engine';
import { canonicalYouTubeUrl } from '../../adapters/youtube-adapter';
import { genericSiteForUrl, sameSite, shareableUrl, siteForUrl } from '../../adapters/sites';
import {
  PLAYER_PORT_NAME,
  panelToPlayerSchema,
  playerReadySchema,
  playerToPanelSchema,
  type PanelToPlayer,
} from './messages';

export type PlayerBridgeEvent =
  | { kind: 'event'; event: PlaybackEvent }
  | { kind: 'attached'; tabId: number | null }
  | { kind: 'snapshot'; snapshot: PlaybackSnapshot | null }
  | { kind: 'play-blocked' }
  | { kind: 'active-tab'; tab: ActiveTabInfo | null };

export interface ActiveTabInfo {
  id: number;
  /** Known only for built-in sites, or for any site once website access was granted. */
  url: string | null;
  title: string | null;
}

type ChromeLike = Pick<typeof chrome, 'tabs' | 'runtime'> &
  Partial<Pick<typeof chrome, 'permissions' | 'scripting' | 'windows'>>;

const GENERIC_SCRIPT = 'content-scripts/generic.js';
/** Asked for once, the first time a non-built-in site is synced. */
export const ALL_SITES = { origins: ['https://*/*', 'http://*/*'] };

export class PlayerBridge implements PlayerControl {
  private tabId: number | null = null;
  private pendingTabId: number | null = null;
  private port: chrome.runtime.Port | null = null;
  private last: PlaybackSnapshot | null = null;
  private lastReceivedAt = 0;
  private readonly listeners = new Set<(e: PlayerBridgeEvent) => void>();
  private readonly onRuntimeMessage = (message: unknown, sender: chrome.runtime.MessageSender) => {
    if (!playerReadySchema.safeParse(message).success) return;
    const tabId = sender.tab?.id;
    if (tabId === undefined) return;
    if (tabId === this.tabId || tabId === this.pendingTabId) void this.attachTab(tabId);
    // Bound to one tab: only ever attach to it.
    else if (this.homeTabId !== null) {
      if (tabId === this.homeTabId) void this.attachTab(tabId);
    }
    // Unbound (panel opened as a page): use the supported site the user is looking at.
    else if (this.tabId === null && this.pendingTabId === null && sender.tab?.active) void this.attachTab(tabId);
  };
  private readonly onTabRemoved = (tabId: number) => {
    if (tabId === this.tabId) this.detach();
    if (tabId === this.pendingTabId) this.pendingTabId = null;
    void this.refreshActiveTab();
  };
  private readonly onTabUpdated = (tabId: number, info: chrome.tabs.OnUpdatedInfo) => {
    // A generic site has no manifest content script: re-inject after each page load.
    if ((tabId === this.tabId || tabId === this.pendingTabId) && info.status === 'complete') {
      void this.injectGenericIfNeeded(tabId);
    }
    if (info.status === 'complete' || info.url || info.title) void this.refreshActiveTab();
  };
  private readonly onActivated = () => void this.refreshActiveTab();
  private readonly onFocusChanged = () => void this.refreshActiveTab();
  private activeTab: ActiveTabInfo | null = null;

  /** Website access (optional host permissions) granted, cached for synchronous checks. */
  hasWebsiteAccess = false;

  /**
   * @param homeTabId The tab this side panel is bound to. Sync stays in that tab: videos the
   *                  friend picks open there, and other tabs are ignored. null = unbound.
   */
  constructor(
    private readonly api: ChromeLike = chrome,
    private readonly now: () => number = Date.now,
    private homeTabId: number | null = null,
  ) {
    void api.permissions?.contains(ALL_SITES).then(
      (v) => {
        this.hasWebsiteAccess = v;
      },
      () => {},
    );
    api.runtime.onMessage.addListener(this.onRuntimeMessage);
    api.tabs.onRemoved.addListener(this.onTabRemoved);
    api.tabs.onUpdated?.addListener(this.onTabUpdated);
    api.tabs.onActivated?.addListener(this.onActivated);
    api.windows?.onFocusChanged?.addListener(this.onFocusChanged);
    void this.refreshActiveTab();
  }

  get currentActiveTab(): ActiveTabInfo | null {
    return this.activeTab;
  }

  get isConnected(): boolean {
    return this.port !== null;
  }

  get boundTabId(): number | null {
    return this.homeTabId;
  }

  /** Binds sync to the tab the side panel was opened on (the call itself runs elsewhere). */
  setHomeTab(tabId: number | null): void {
    if (tabId === this.homeTabId) return;
    this.homeTabId = tabId;
    // Attached to another tab while unbound (e.g. the active tab at start-up): let it go.
    if (tabId !== null && this.tabId !== null && this.tabId !== tabId) this.detach();
    if (tabId !== null && this.pendingTabId !== null && this.pendingTabId !== tabId) this.pendingTabId = null;
    this.activeTab = null; // re-evaluate the (now bound) tab
    void this.refreshActiveTab();
  }

  /** The tab that matters: the bound tab, or (unbound) the tab the user is looking at. */
  private async relevantTab(): Promise<chrome.tabs.Tab | undefined> {
    if (this.homeTabId !== null) return this.api.tabs.get(this.homeTabId);
    const [tab] = await this.api.tabs.query({ active: true, lastFocusedWindow: true });
    return tab;
  }

  /** Tracks the relevant tab (for auto-attach and the "Sync this site?" suggestion). */
  private async refreshActiveTab(): Promise<void> {
    let tab: chrome.tabs.Tab | undefined;
    try {
      tab = await this.relevantTab();
    } catch {
      return;
    }
    const next: ActiveTabInfo | null = tab?.id !== undefined ? { id: tab.id, url: tab.url ?? null, title: tab.title ?? null } : null;
    const prev = this.activeTab;
    if (prev?.id === next?.id && prev?.url === next?.url && prev?.title === next?.title) return;
    this.activeTab = next;
    this.emit({ kind: 'active-tab', tab: next });
    // A built-in site in the relevant tab and nothing connected: attach right away.
    if (next && !this.port && this.pendingTabId === null && siteForUrl(next.url) && (this.tabId === null || this.tabId === next.id)) {
      void this.attachTab(next.id);
    }
  }

  private async injectGenericIfNeeded(tabId: number): Promise<void> {
    const { scripting, permissions } = this.api;
    if (!scripting || !permissions) return;
    let tab: chrome.tabs.Tab;
    try {
      tab = await this.api.tabs.get(tabId);
    } catch {
      return;
    }
    if (!genericSiteForUrl(tab.url)) return;
    if (!(await permissions.contains(ALL_SITES).catch(() => false))) return;
    await scripting.executeScript({ target: { tabId, allFrames: true }, files: [GENERIC_SCRIPT] }).catch(() => {});
  }

  get attachedTabId(): number | null {
    return this.tabId;
  }

  subscribe(listener: (e: PlayerBridgeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /**
   * Attaches to the active tab. Built-in sites have their content script already. Any other
   * website needs website access, asked for once (must run from a click); after that every site
   * works with one click. The generic player bridge is injected only into the tab being synced.
   */
  async attachActiveTab(): Promise<'attached' | 'not-supported' | 'no-video' | 'denied' | 'failed'> {
    const { permissions, scripting } = this.api;
    let tab = await this.relevantTab().catch(() => undefined);
    if (!tab?.id) return 'not-supported';
    if (siteForUrl(tab.url)) return (await this.attachTab(tab.id)) ? 'attached' : 'failed';
    if (!permissions || !scripting) return 'not-supported';

    // Without website access we cannot even see the tab's address yet.
    if (!(await permissions.contains(ALL_SITES).catch(() => false))) {
      const granted = await permissions.request(ALL_SITES).catch(() => false);
      if (!granted) return 'denied';
      this.hasWebsiteAccess = true;
      tab = await this.relevantTab().catch(() => undefined);
      if (!tab?.id) return 'not-supported';
    }
    if (!genericSiteForUrl(tab.url)) return 'not-supported';
    try {
      await scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: [GENERIC_SCRIPT] });
    } catch {
      return 'failed';
    }
    return (await this.attachTab(tab.id)) ? 'attached' : 'no-video';
  }

  /** Opens a site (YouTube by default) in the bound tab, or a new tab when unbound. */
  async openYouTube(url = 'https://www.youtube.com/'): Promise<void> {
    if (this.homeTabId !== null) {
      this.pendingTabId = this.homeTabId;
      await this.api.tabs.update(this.homeTabId, { url, active: true });
      return;
    }
    const tab = await this.api.tabs.create({ url, active: true });
    if (tab.id !== undefined) {
      this.pendingTabId = tab.id;
      if (this.tabId === null) this.setTab(null);
    }
  }

  async attachTab(tabId: number): Promise<boolean> {
    this.disconnectPort();
    let port: chrome.runtime.Port;
    try {
      port = this.api.tabs.connect(tabId, { name: PLAYER_PORT_NAME });
    } catch {
      return false;
    }
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        port.disconnect();
        resolve(false);
      }, 3000);
      port.onMessage.addListener((raw: unknown) => {
        const parsed = playerToPanelSchema.safeParse(raw);
        if (!parsed.success) return;
        const msg = parsed.data;
        if (msg.type === 'hello' && !settled) {
          settled = true;
          clearTimeout(timer);
          // Bound to another tab while this connection was being made: drop it.
          if (this.homeTabId !== null && tabId !== this.homeTabId) {
            port.disconnect();
            resolve(false);
            return;
          }
          this.port = port;
          this.pendingTabId = this.pendingTabId === tabId ? null : this.pendingTabId;
          this.setSnapshot(msg.snapshot);
          this.setTab(tabId);
          resolve(true);
          return;
        }
        if (this.port !== port) return;
        if (msg.type === 'state') this.setSnapshot(msg.snapshot);
        else if (msg.type === 'event') {
          this.setSnapshot(msg.event.snapshot);
          this.emit({ kind: 'event', event: msg.event });
        } else if (msg.type === 'command-error' && msg.code === 'PLAY_BLOCKED') this.emit({ kind: 'play-blocked' });
      });
      port.onDisconnect.addListener(() => {
        void this.api.runtime.lastError; // mark as read
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(false);
        }
        if (this.port === port) {
          // Tab navigated or reloaded: keep the tab, wait for WP_PLAYER_READY to reconnect.
          this.port = null;
          this.setSnapshot(null);
        }
      });
    });
  }

  detach(): void {
    this.disconnectPort();
    this.setSnapshot(null);
    this.setTab(null);
  }

  dispose(): void {
    this.detach();
    this.api.runtime.onMessage.removeListener(this.onRuntimeMessage);
    this.api.tabs.onRemoved.removeListener(this.onTabRemoved);
    this.api.tabs.onUpdated?.removeListener(this.onTabUpdated);
    this.api.tabs.onActivated?.removeListener(this.onActivated);
    this.api.windows?.onFocusChanged?.removeListener(this.onFocusChanged);
    this.listeners.clear();
  }

  // ---- PlayerControl --------------------------------------------------------

  isAttached(): boolean {
    return this.tabId !== null;
  }

  getSnapshot(): PlaybackSnapshot | null {
    const s = this.last;
    if (!s || !this.port) return null;
    if (s.paused || s.buffering || s.ad) return s;
    const elapsed = Math.max(0, (this.now() - s.at) / 1000);
    // Content script reports every second; extrapolate between reports.
    return { ...s, time: s.time + Math.min(elapsed, 5) * s.rate, at: this.now() };
  }

  play(): void {
    this.post({ type: 'play' });
  }

  pause(): void {
    this.post({ type: 'pause' });
  }

  seek(seconds: number): void {
    this.post({ type: 'seek', time: Math.max(0, seconds) });
  }

  setRate(rate: number): void {
    this.post({ type: 'rate', rate });
  }

  openVideo(snapshot: PlaybackSnapshot, atSeconds: number, userInitiated = false): void {
    let url =
      shareableUrl(snapshot.url) ??
      (snapshot.platform === 'youtube' && snapshot.videoId ? canonicalYouTubeUrl(snapshot.videoId) : null);
    if (!url) return;
    // YouTube can start at a time from the URL; other sites are seeked once the player attaches.
    if (snapshot.platform === 'youtube') url = `${url}&t=${Math.max(0, Math.floor(atSeconds))}s`;
    const onSameSite = Boolean(this.last?.url && sameSite(this.last.url, url));
    // Never open an arbitrary website automatically: only built-in sites, the same site as the
    // tab we're synced with, or when the user clicked "Watch along".
    if (snapshot.platform === 'web' && !userInitiated && !onSameSite) return;
    const target = url;
    const go = () => {
      if (this.tabId !== null && this.port && onSameSite) {
        this.post({ type: 'navigate', url: target });
      } else if (this.tabId !== null) {
        void this.api.tabs.update(this.tabId, { url: target });
      } else {
        void this.openYouTube(target);
      }
    };
    const permissions = this.api.permissions;
    if (snapshot.platform !== 'web' || !permissions) return go();
    // Other websites need the one-time website access (this runs from the user's click).
    void permissions.contains(ALL_SITES).then((has) =>
      has
        ? go()
        : permissions.request(ALL_SITES).then(
            (ok) => {
              this.hasWebsiteAccess = ok;
              if (ok) go();
            },
            () => undefined,
          ),
    );
  }

  // ---------------------------------------------------------------------------

  private post(message: PanelToPlayer): void {
    if (!this.port || !panelToPlayerSchema.safeParse(message).success) return;
    try {
      this.port.postMessage(message);
    } catch {
      this.port = null;
    }
  }

  private disconnectPort(): void {
    const p = this.port;
    this.port = null;
    try {
      p?.disconnect();
    } catch {
      /* ignore */
    }
  }

  private setTab(tabId: number | null): void {
    this.tabId = tabId;
    this.emit({ kind: 'attached', tabId });
  }

  private setSnapshot(snapshot: PlaybackSnapshot | null): void {
    this.last = snapshot;
    this.lastReceivedAt = this.now();
    this.emit({ kind: 'snapshot', snapshot });
  }

  private emit(e: PlayerBridgeEvent): void {
    for (const l of [...this.listeners]) l(e);
  }
}
