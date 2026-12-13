/**
 * Side-panel side of the slide-out drawer on the movie page.
 *
 * Chrome's side panel cannot float over the page and is hidden while a video is in full screen, so
 * the party's essentials (call video, mic/camera, chat) are mirrored into a drawer that the movie
 * tab shows over the video. The call stays here: the drawer gets a serializable view of the room,
 * sends back actions, and receives the video tracks over a local loopback RTCPeerConnection
 * (MediaStreams cannot be passed between extension contexts). Audio keeps playing here only.
 */
import type { RoomSession, RoomSnapshot } from '../room/room-session';
import {
  DRAWER_SCRIPT,
  OVERLAY_PORT_NAME,
  drawerHelloSchema,
  overlayToPanelSchema,
  type DrawerState,
  type OverlayView,
  type PanelToOverlay,
} from './overlay-protocol';

type ChromeLike = Pick<typeof chrome, 'runtime' | 'tabs'> & Partial<Pick<typeof chrome, 'scripting'>>;

const IN_ROOM = new Set(['creating', 'waiting', 'joining', 'connecting', 'connected']);
/** Chat sent to the drawer: the latest messages are enough there. */
const DRAWER_CHAT_ITEMS = 150;

export class OverlayHost {
  private port: chrome.runtime.Port | null = null;
  private loop: RTCPeerConnection | null = null;
  private senders: { peer: RTCRtpSender; self: RTCRtpSender } | null = null;
  private open = false;
  private lastView = '';
  private lastDrawer = '';
  private queued = false;
  private signalChain: Promise<void> = Promise.resolve();
  private disposed = false;
  private readonly unsubscribe: () => void;

  private readonly onConnect = (port: chrome.runtime.Port) => {
    if (port.name !== OVERLAY_PORT_NAME) return;
    const tabId = port.sender?.tab?.id;
    const fromOverlay = port.sender?.id === this.api.runtime.id && port.sender?.url?.startsWith(this.api.runtime.getURL('/overlay.html'));
    if (!fromOverlay || tabId === undefined || tabId !== this.partyTabId()) {
      port.disconnect();
      return;
    }
    this.closeOverlay();
    this.port = port;
    this.open = false;
    port.onMessage.addListener((raw: unknown) => this.onOverlayMessage(raw));
    port.onDisconnect.addListener(() => {
      if (this.port === port) this.closeOverlay();
    });
    this.lastView = '';
    this.startLoopback();
    this.flush();
  };

  private readonly onMessage = (message: unknown, sender: chrome.runtime.MessageSender, sendResponse: (r: unknown) => void) => {
    if (!drawerHelloSchema.safeParse(message).success) return false;
    if (sender.id !== this.api.runtime.id || sender.tab?.id === undefined || sender.frameId !== 0) return false;
    if (sender.tab.id !== this.partyTabId()) return false;
    sendResponse(this.drawerState());
    return false;
  };

  private readonly onTabUpdated = (tabId: number, info: chrome.tabs.OnUpdatedInfo) => {
    // Sites without a built-in content script lose the drawer on each page load: put it back.
    if (tabId === this.partyTabId() && info.status === 'complete') {
      this.lastDrawer = '';
      void this.pushDrawer();
    }
  };

  constructor(
    private readonly session: RoomSession,
    private readonly boundTabId: number | null,
    private readonly api: ChromeLike = chrome,
    private readonly RTC: typeof RTCPeerConnection = RTCPeerConnection,
  ) {
    api.runtime.onConnect.addListener(this.onConnect);
    api.runtime.onMessage.addListener(this.onMessage);
    api.tabs.onUpdated?.addListener(this.onTabUpdated);
    this.unsubscribe = session.subscribe(() => this.schedule());
    this.schedule();
  }

  dispose(): void {
    this.disposed = true;
    this.unsubscribe();
    this.api.runtime.onConnect.removeListener(this.onConnect);
    this.api.runtime.onMessage.removeListener(this.onMessage);
    this.api.tabs.onUpdated?.removeListener(this.onTabUpdated);
    const tabId = this.partyTabId();
    if (tabId !== null) void this.send(tabId, { type: 'WP_DRAWER', enabled: false, peerMessages: 0 });
    this.closeOverlay();
  }

  /** The tab that shows the drawer: the panel's own tab, or the synced tab when unbound. */
  private partyTabId(): number | null {
    return this.boundTabId ?? this.session.getSnapshot().playback.attachedTabId;
  }

  private inRoom(snap = this.session.getSnapshot()): boolean {
    return IN_ROOM.has(snap.phase);
  }

  private drawerState(): DrawerState {
    const snap = this.session.getSnapshot();
    return {
      type: 'WP_DRAWER',
      enabled: this.inRoom(snap),
      peerMessages: snap.chat.filter((c) => c.kind === 'message' && c.from === 'peer').length,
    };
  }

  /** Snapshots change many times a second: batch them (microtasks are not throttled when hidden). */
  private schedule(): void {
    if (this.queued || this.disposed) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      if (!this.disposed) this.flush();
    });
  }

  private flush(): void {
    void this.pushDrawer();
    this.pushView();
    this.updateTracks();
  }

  private async pushDrawer(): Promise<void> {
    const tabId = this.partyTabId();
    if (tabId === null) return;
    const state = this.drawerState();
    const key = `${tabId}:${state.enabled}:${state.peerMessages}`;
    if (key === this.lastDrawer) return;
    this.lastDrawer = key;
    if (await this.send(tabId, state)) return;
    if (!state.enabled || !this.api.scripting) return;
    // No drawer script in the tab yet (a site without a built-in script, or the tab was open before
    // the extension was installed or updated): inject it, then tell it again.
    try {
      await this.api.scripting.executeScript({ target: { tabId, frameIds: [0] }, files: [DRAWER_SCRIPT] });
    } catch {
      return; // no access to this page (e.g. chrome:// or the web store)
    }
    await this.send(tabId, this.drawerState());
  }

  private async send(tabId: number, state: DrawerState): Promise<boolean> {
    try {
      await this.api.tabs.sendMessage(tabId, state, { frameId: 0 });
      return true;
    } catch {
      return false;
    }
  }

  private pushView(): void {
    if (!this.port) return;
    const view = toOverlayView(this.session.getSnapshot());
    const key = JSON.stringify(view);
    if (key === this.lastView) return;
    this.lastView = key;
    this.post({ type: 'view', view });
  }

  private post(message: PanelToOverlay): void {
    try {
      this.port?.postMessage(message);
    } catch {
      this.closeOverlay();
    }
  }

  private onOverlayMessage(raw: unknown): void {
    const parsed = overlayToPanelSchema.safeParse(raw);
    if (!parsed.success) return;
    const msg = parsed.data;
    switch (msg.type) {
      case 'toggle-mic':
        void this.session.toggleMic();
        break;
      case 'toggle-camera':
        void this.session.toggleCamera();
        break;
      case 'chat':
        this.session.sendChat(msg.text);
        break;
      case 'chat-action':
        if (msg.action.type === 'open-video' && msg.action.snapshot) this.session.openPeerVideo(msg.action.snapshot);
        else if (msg.action.type === 'resync') this.session.resync();
        else if (msg.action.type === 'open-youtube') void this.session.openYouTube();
        break;
      case 'visible':
        this.open = msg.open;
        this.updateTracks();
        break;
      case 'sdp':
      case 'ice': {
        // In order: a candidate must not overtake the answer it belongs to.
        const pc = this.loop;
        if (!pc) break;
        this.signalChain = this.signalChain.then(async () => {
          if (this.loop !== pc) return;
          if (msg.type === 'ice') await pc.addIceCandidate(msg.candidate).catch(() => {});
          else if (msg.description.type === 'answer') await pc.setRemoteDescription(msg.description).catch(() => this.restartLoopback());
        });
        break;
      }
    }
  }

  // ---- Loopback video into the drawer -------------------------------------------------------

  private startLoopback(): void {
    const pc = new this.RTC({ iceServers: [] });
    this.loop = pc;
    // mid 0 = friend, mid 1 = you. Video only: audio keeps playing in the side panel.
    const peer = pc.addTransceiver('video', { direction: 'sendonly' }).sender;
    const self = pc.addTransceiver('video', { direction: 'sendonly' }).sender;
    this.senders = { peer, self };
    pc.onicecandidate = (e) => {
      if (e.candidate && this.loop === pc) this.post({ type: 'ice', candidate: e.candidate.toJSON() as { candidate: string } });
    };
    pc.onconnectionstatechange = () => {
      if (this.loop === pc && pc.connectionState === 'failed') this.restartLoopback();
    };
    void (async () => {
      try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        if (this.loop !== pc || !pc.localDescription) return;
        this.post({ type: 'sdp', description: { type: 'offer', sdp: pc.localDescription.sdp } });
      } catch {
        /* the overlay went away */
      }
    })();
    this.updateTracks();
  }

  private restartLoopback(): void {
    if (!this.port) return;
    this.stopLoopback();
    this.startLoopback();
  }

  private stopLoopback(): void {
    this.loop?.close();
    this.loop = null;
    this.senders = null;
  }

  /** Feeds the current call video in while the drawer is open; nothing is encoded while closed. */
  private updateTracks(): void {
    if (!this.senders) return;
    const snap = this.session.getSnapshot();
    const peerTrack = this.open ? (snap.remoteStream?.getVideoTracks()[0] ?? null) : null;
    const selfTrack = this.open ? (snap.media.localStream?.getVideoTracks()[0] ?? null) : null;
    if (this.senders.peer.track !== peerTrack) void this.senders.peer.replaceTrack(peerTrack).catch(() => {});
    if (this.senders.self.track !== selfTrack) void this.senders.self.replaceTrack(selfTrack).catch(() => {});
  }

  private closeOverlay(): void {
    const port = this.port;
    this.port = null;
    this.open = false;
    this.stopLoopback();
    try {
      port?.disconnect();
    } catch {
      /* already gone */
    }
  }
}

/** The part of the room the drawer shows. Plain data: it crosses a runtime Port. */
export function toOverlayView(snap: RoomSnapshot): OverlayView {
  const { peer, media } = snap;
  const reconnecting =
    Boolean(peer) && (snap.peerConnection === 'disconnected' || (peer !== null && !peer.signalingConnected && snap.peerConnection !== 'connected'));
  let connection: OverlayView['connection'];
  if (snap.phase === 'waiting') connection = { text: peer ? 'Waiting' : 'Waiting for your friend', tone: 'warn' };
  else if (snap.phase === 'connected' && snap.link === 'server') connection = { text: 'Chat & sync only', tone: 'warn' };
  else if (snap.phase === 'connected') connection = { text: 'Connected', tone: 'ok' };
  else connection = { text: snap.everConnected ? 'Reconnecting' : 'Connecting', tone: 'warn' };
  return {
    self: { name: snap.selfName, mic: media.mic, camera: media.camera },
    peer: peer ? { name: peer.name, mic: peer.mic, camera: peer.camera, reconnecting } : null,
    connection,
    chatOpen: snap.channel === 'open',
    chat: snap.chat.slice(-DRAWER_CHAT_ITEMS),
  };
}
