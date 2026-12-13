/**
 * Side-panel stand-in for the RoomSession that runs in the offscreen document. Same methods and
 * snapshot as RoomSession, so the UI is unchanged; calls go over a runtime Port and the call video
 * arrives over a local loopback RTCPeerConnection. Closing the panel only closes this view.
 */
import type { RoomSnapshot } from '../room/room-session';
import type { PlaybackSnapshot } from '../../types/playback';
import type { Preferences } from '../extension/storage';
import { ENSURE_SESSION_MESSAGE, LOOPBACK_SLOTS, VIEW_PORT_NAME, type HostToView, type ViewMethod, type ViewToHost, type WireSnapshot } from './view-protocol';

type AttachResult = 'attached' | 'not-supported' | 'no-video' | 'denied' | 'failed';

export class RemoteSession {
  private wire: WireSnapshot | null = null;
  private snap: RoomSnapshot | null = null;
  private readonly listeners = new Set<() => void>();
  private port: chrome.runtime.Port | null = null;
  private nextId = 1;
  private readonly calls = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private loop: RTCPeerConnection | null = null;
  private chain: Promise<void> = Promise.resolve();
  private streams: { peer: MediaStream | null; self: MediaStream | null } = { peer: null, self: null };
  private disposed = false;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly tabId: number | null) {
    void this.connect();
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /** null until the offscreen document answered. */
  getSnapshot = (): RoomSnapshot | null => this.snap;

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.retryTimer);
    this.loop?.close();
    this.port?.disconnect();
  }

  // ---- RoomSession API used by the UI ------------------------------------------------------

  create = (name: string) => this.call('create', name) as Promise<void>;
  join = (roomId: string, token: string, name: string) => this.call('join', roomId, token, name) as Promise<void>;
  leave = () => this.call('leave') as Promise<void>;
  backToHome = () => void this.call('backToHome');
  retry = () => void this.call('retry');
  reconnect = () => void this.call('reconnect');
  dismissError = () => void this.call('dismissError');
  dismissSuggestion = () => void this.call('dismissSuggestion');
  dismissToast = () => void this.call('dismissToast');
  notify = (text: string, tone: 'info' | 'warn' = 'info') => void this.call('notify', text, tone);
  openPeerVideo = (snapshot: PlaybackSnapshot) => void this.call('openPeerVideo', snapshot);
  openYouTube = (url?: string) => this.call('openYouTube', ...(url ? [url] : [])) as Promise<void>;
  resync = () => void this.call('resync');
  setSharedControls = (shared: boolean) => void this.call('setSharedControls', shared);
  toggleCamera = () => this.call('toggleCamera') as Promise<void>;
  toggleMic = () => this.call('toggleMic') as Promise<void>;
  turnMicOff = () => this.call('turnMicOff') as Promise<void>;
  sendChat = (text: string) => void this.call('sendChat', text);
  attachActiveTab = () => this.call('attachActiveTab') as Promise<AttachResult>;
  setPreferences = (prefs: Preferences) => void this.call('setPreferences', prefs);

  readonly media = {
    enableCamera: () => this.call('media.enableCamera') as Promise<void>,
    enableMic: () => this.call('media.enableMic') as Promise<void>,
    queryPermission: (device: 'camera' | 'mic') => this.call('media.queryPermission', device) as Promise<PermissionState | 'unknown'>,
    refreshDevices: () => this.call('media.refreshDevices') as Promise<void>,
    switchCamera: (id: string) => this.call('media.switchCamera', id) as Promise<void>,
    switchMic: (id: string) => this.call('media.switchMic', id) as Promise<void>,
  };

  // ---- Port --------------------------------------------------------------------------------

  private call(method: ViewMethod, ...args: unknown[]): Promise<unknown> {
    const port = this.port;
    if (!port) return Promise.reject(new Error('Watch Party is starting, try again in a moment.'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.calls.set(id, { resolve, reject });
      this.send({ type: 'call', id, method, args });
    });
  }

  private send(message: ViewToHost): void {
    try {
      this.port?.postMessage(message);
    } catch {
      /* reconnecting */
    }
  }

  private async connect(): Promise<void> {
    if (this.disposed) return;
    // Make sure the offscreen document (where the call lives) exists.
    const ok = await chrome.runtime.sendMessage({ type: ENSURE_SESSION_MESSAGE }).catch(() => null);
    if (!(ok as { ok?: boolean } | null)?.ok) {
      this.retryTimer = setTimeout(() => void this.connect(), 500);
      return;
    }
    const port = chrome.runtime.connect({ name: VIEW_PORT_NAME });
    this.port = port;
    port.onMessage.addListener((raw: unknown) => this.onMessage(raw as HostToView));
    port.onDisconnect.addListener(() => this.dropPort(port));
    if (this.tabId !== null) void this.call('bindTab', this.tabId).catch(() => {});
    // No answer (the document was replaced mid-start): connect again.
    setTimeout(() => {
      if (this.port !== port || this.wire) return;
      port.disconnect(); // does not fire our own onDisconnect
      this.dropPort(port);
    }, 3000);
  }

  private dropPort(port: chrome.runtime.Port): void {
    if (this.port !== port) return;
    this.port = null;
    for (const c of this.calls.values()) c.reject(new Error('Disconnected'));
    this.calls.clear();
    this.resetLoop();
    this.retryTimer = setTimeout(() => void this.connect(), 500);
  }

  private onMessage(msg: HostToView): void {
    if (msg.type === 'snap') {
      this.wire = msg.snap;
      this.rebuild();
    } else if (msg.type === 'result') {
      const c = this.calls.get(msg.id);
      if (!c) return;
      this.calls.delete(msg.id);
      if (msg.ok) c.resolve(msg.value);
      else c.reject(new Error(msg.error ?? 'Failed'));
    } else if (msg.type === 'sdp' || msg.type === 'ice') {
      this.chain = this.chain.then(() => this.onSignal(msg)).catch(() => {});
    }
  }

  private async onSignal(msg: Extract<HostToView, { type: 'sdp' | 'ice' }>): Promise<void> {
    if (msg.type === 'ice') {
      await this.loop?.addIceCandidate(msg.candidate).catch(() => {});
      return;
    }
    if (msg.description.type !== 'offer') return;
    this.resetLoop();
    const pc = new RTCPeerConnection({ iceServers: [] });
    this.loop = pc;
    pc.ontrack = (e) => {
      const slot = LOOPBACK_SLOTS[Number(e.transceiver.mid)];
      if (!slot) return;
      this.streams = { ...this.streams, [slot]: new MediaStream([e.track]) };
      this.rebuild();
    };
    pc.onicecandidate = (e) => {
      if (e.candidate && this.loop === pc) this.send({ type: 'ice', candidate: e.candidate.toJSON() });
    };
    await pc.setRemoteDescription(msg.description);
    await pc.setLocalDescription(await pc.createAnswer());
    if (this.loop === pc && pc.localDescription) this.send({ type: 'sdp', description: { type: 'answer', sdp: pc.localDescription.sdp } });
  }

  private resetLoop(): void {
    this.loop?.close();
    this.loop = null;
    this.streams = { peer: null, self: null };
  }

  /** The UI's RoomSnapshot: wire data plus the loopback video streams. */
  private rebuild(): void {
    const w = this.wire;
    if (!w) return;
    this.snap = {
      ...w,
      remoteStream: w.peer ? this.streams.peer : null,
      media: {
        ...w.media,
        cameras: w.media.cameras as unknown as MediaDeviceInfo[],
        mics: w.media.mics as unknown as MediaDeviceInfo[],
        localStream: w.media.camera === 'on' ? this.streams.self : null,
      },
    };
    for (const l of [...this.listeners]) l();
  }
}
