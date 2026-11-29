/**
 * RoomSession: the watch party state machine used by the side panel UI.
 *
 * Owns one SignalingClient, at most one PeerSession, the PeerChannel (data channel),
 * the MediaController and the SyncEngine, and exposes an immutable snapshot for React
 * (useSyncExternalStore).
 *
 *   idle → creating → waiting ─(guest joins)→ connecting → connected
 *   idle → joining ──────────────────────────→ connecting → connected
 *   any  → ended (host left / room expired / we left)    any → failed (recoverable)
 */
import { buildInviteUrl, type IceServer, type Participant, type Role, type ServerMessage } from '../../../shared/signaling';
import { shortId } from '../../../shared/ids';
import type { PlaybackSnapshot } from '../../types/playback';
import { SignalingClient, SignalingError, type SignalingStatus } from '../signaling/signaling-client';
import { PeerSession, type PeerSessionEvent } from '../webrtc/peer-session';
import { PeerChannel, type ChannelState } from '../datachannel/peer-channel';
import type { AnyPeerMessage, ControlMode } from '../datachannel/protocol';
import { MediaController, type MediaSnapshot } from '../media/media-controller';
import { SyncEngine, type PlayerControl, type SyncNotice } from '../synchronization/sync-engine';
import type { ActiveTabInfo, PlayerBridgeEvent } from '../extension/player-bridge';
import type { ActiveRoom, Preferences } from '../extension/storage';
import { buildIceServers } from '../extension/storage';
import { formatTime } from '../../utils/format';
import { anySiteForUrl, platformName, siteForUrl } from '../../adapters/sites';

export type Phase = 'idle' | 'creating' | 'waiting' | 'joining' | 'connecting' | 'connected' | 'failed' | 'ended';

export type ChatItem =
  | {
      kind: 'message';
      id: string;
      from: 'self' | 'peer';
      name: string;
      text: string;
      ts: number;
      status: 'sending' | 'sent' | 'delivered';
    }
  | {
      kind: 'system';
      id: string;
      text: string;
      ts: number;
      tone: 'info' | 'warn';
      action?: { label: string; type: 'open-video' | 'resync' | 'open-youtube'; snapshot?: PlaybackSnapshot };
    };

export interface PeerInfo {
  id: string;
  name: string;
  role: Role;
  signalingConnected: boolean;
  camera: 'on' | 'off';
  mic: 'on' | 'muted' | 'off';
  playerAttached: boolean;
}

export interface RoomError {
  code: string;
  title: string;
  message: string;
  canRetry: boolean;
}

export type EndReason = 'host_left' | 'host_timeout' | 'expired' | 'inactive' | 'left' | 'removed';

export interface RoomSnapshot {
  phase: Phase;
  role: Role | null;
  roomId: string | null;
  inviteUrl: string | null;
  selfName: string;
  selfId: string | null;
  peer: PeerInfo | null;
  signaling: SignalingStatus;
  peerConnection: RTCPeerConnectionState | 'none';
  channel: ChannelState;
  route: 'direct' | 'relay' | 'unknown' | null;
  remoteStream: MediaStream | null;
  media: MediaSnapshot;
  chat: ChatItem[];
  playback: {
    attachedTabId: number | null;
    local: PlaybackSnapshot | null;
    peer: PlaybackSnapshot | null;
    mode: ControlMode;
    canControl: boolean;
    diverged: boolean;
    drift: number | null;
    playBlocked: boolean;
    /** The user switched to another tab with a website: offer to sync it instead. */
    suggestion: { tabId: number; site: string; title: string | null; builtIn: boolean } | null;
  };
  error: RoomError | null;
  endedReason: EndReason | null;
  /** True once the P2P link has been up in this room (keeps the room UI during reconnects). */
  everConnected: boolean;
  /** How chat and sync travel: directly, or through the signaling server (no video call). */
  link: 'direct' | 'server' | null;
  toast: { id: string; text: string; tone: 'info' | 'warn' } | null;
}

export interface PlayerLike extends PlayerControl {
  subscribe(listener: (e: PlayerBridgeEvent) => void): () => void;
  attachActiveTab(): Promise<'attached' | 'not-supported' | 'no-video' | 'denied' | 'failed'>;
  openYouTube(url?: string): Promise<void>;
  readonly attachedTabId: number | null;
  readonly currentActiveTab?: ActiveTabInfo | null;
  readonly isConnected?: boolean;
  readonly boundTabId?: number | null;
  readonly hasWebsiteAccess?: boolean;
}

export interface RoomSessionDeps {
  signalingUrl: string;
  inviteBaseUrl?: string;
  prefs: Preferences;
  media: MediaController;
  player: PlayerLike;
  createSignaling?: () => SignalingClient;
  persist?: (room: ActiveRoom | null) => void | Promise<void>;
  RTCPeerConnectionImpl?: typeof RTCPeerConnection;
  MediaStreamImpl?: typeof MediaStream;
  now?: () => number;
  /** Peer connection establishment timeout. */
  connectTimeoutMs?: number;
}

const MAX_CHAT_ITEMS = 500;

export class RoomSession {
  private snap: RoomSnapshot;
  private readonly listeners = new Set<() => void>();
  private signaling: SignalingClient | null = null;
  private peerSession: PeerSession | null = null;
  private readonly channel: PeerChannel;
  private readonly engine: SyncEngine;
  private serverIceServers: IceServer[] = [];
  private sessionToken: string | null = null;
  private disposers: Array<() => void> = [];
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private probeResolvers = new Map<number, (ok: boolean) => void>();
  private lastBlockedToastAt = 0;
  private statusTimer: ReturnType<typeof setTimeout> | null = null;
  private recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private recoveryCheckTimer: ReturnType<typeof setTimeout> | null = null;
  private recoveryAttempts = 0;
  private readonly dismissedTabs = new Set<string>();
  /** No direct connection possible: chat and sync go through the signaling server. */
  private serverFallback = false;
  private lastFailureExplanation = '';
  /** Rebuild the peer connection once the signaling rejoin (with fresh ICE servers) completes. */
  private pendingRebuild = false;
  private peerRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly now: () => number;
  private prefs: Preferences;

  constructor(private readonly deps: RoomSessionDeps) {
    this.now = deps.now ?? Date.now;
    this.prefs = deps.prefs;
    this.channel = new PeerChannel(this.now);
    this.engine = new SyncEngine({
      role: 'host',
      mode: deps.prefs.sharedControls ? 'shared' : 'host',
      thresholds: { ignoreBelowSec: deps.prefs.ignoreDriftBelowSec, seekAboveSec: deps.prefs.seekDriftAboveSec },
      now: this.now,
      player: deps.player,
      send: (type, payload) => {
        this.channel.send(type, payload);
      },
      onNotice: (n) => this.onSyncNotice(n),
    });
    this.snap = {
      phase: 'idle',
      role: null,
      roomId: null,
      inviteUrl: null,
      selfName: deps.prefs.displayName,
      selfId: null,
      peer: null,
      signaling: 'idle',
      peerConnection: 'none',
      channel: 'none',
      route: null,
      remoteStream: null,
      media: deps.media.snapshot,
      chat: [],
      playback: {
        attachedTabId: deps.player.attachedTabId,
        local: null,
        peer: null,
        mode: this.engine.mode,
        canControl: true,
        diverged: false,
        drift: null,
        playBlocked: false,
        suggestion: null,
      },
      error: null,
      endedReason: null,
      toast: null,
      everConnected: false,
      link: null,
    };

    this.disposers.push(
      deps.media.subscribe((media) => {
        const prev = this.snap.media;
        this.set({ media });
        if (prev.camera !== media.camera || prev.mic !== media.mic) this.scheduleStatus();
      }),
      deps.player.subscribe((e) => this.onPlayerEvent(e)),
      this.channel.on('state', (state) => this.onChannelState(state)),
      (this.channel.setFallback((text) => this.serverFallback && Boolean(this.signaling?.send({ type: 'RELAY', data: text }))),
      () => this.channel.setFallback(null)),
      this.channel.on('message', (m) => this.onPeerMessage(m)),
    );
  }

  // ---------------------------------------------------------------------------
  // React integration
  // ---------------------------------------------------------------------------

  getSnapshot = (): RoomSnapshot => this.snap;

  /** Device actions (switch camera/mic, refresh device list). */
  get media(): MediaController {
    return this.deps.media;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  // ---------------------------------------------------------------------------
  // Room lifecycle
  // ---------------------------------------------------------------------------

  async create(displayName: string): Promise<void> {
    this.reset({ phase: 'creating', role: 'host', selfName: displayName });
    const signaling = this.newSignaling();
    try {
      const created = await signaling.createRoom(displayName);
      this.sessionToken = created.sessionToken;
      this.serverIceServers = created.iceServers;
      const inviteUrl = buildInviteUrl(this.deps.inviteBaseUrl ?? this.deps.signalingUrl, created.roomId, created.inviteToken);
      this.engine.role = 'host';
      this.set({ phase: 'waiting', roomId: created.roomId, inviteUrl, selfId: created.self.id });
      void this.deps.persist?.({
        roomId: created.roomId,
        sessionToken: created.sessionToken,
        role: 'host',
        displayName,
        inviteUrl,
      });
      this.startTicking();
      void this.applyJoinDevicePrefs();
    } catch (err) {
      this.fail(err, 'create');
    }
  }

  async join(roomId: string, inviteToken: string, displayName: string): Promise<void> {
    this.reset({ phase: 'joining', role: 'guest', selfName: displayName, roomId });
    await this.enterRoom(roomId, { inviteToken }, displayName);
  }

  /** Re-attach to the party after the side panel was reloaded. */
  async resume(room: ActiveRoom, chat: ChatItem[] = [], keepRoomUi = chat.length > 0): Promise<void> {
    this.reset({
      chat: chat.slice(-MAX_CHAT_ITEMS),
      everConnected: keepRoomUi,
      phase: room.role === 'host' ? 'creating' : 'joining',
      role: room.role,
      selfName: room.displayName,
      roomId: room.roomId,
      inviteUrl: room.inviteUrl,
    });
    // Keep the token through a failed attempt so the next automatic retry can still resume.
    this.sessionToken = room.sessionToken;
    await this.enterRoom(room.roomId, { sessionToken: room.sessionToken }, room.displayName);
  }

  private async enterRoom(
    roomId: string,
    auth: { inviteToken: string } | { sessionToken: string },
    displayName: string,
  ): Promise<void> {
    const signaling = this.newSignaling();
    try {
      const joined = await signaling.joinRoom(roomId, auth, displayName);
      const role = joined.self.role;
      this.sessionToken = joined.sessionToken;
      this.serverIceServers = joined.iceServers;
      this.engine.role = role;
      const other = joined.participants.find((p) => p.id !== joined.self.id) ?? null;
      this.set({
        role,
        selfId: joined.self.id,
        peer: other ? this.toPeerInfo(other) : null,
        phase: role === 'host' && !other ? 'waiting' : 'connecting',
      });
      void this.deps.persist?.({
        roomId,
        sessionToken: joined.sessionToken,
        role,
        displayName,
        inviteUrl: this.snap.inviteUrl,
      });
      this.startTicking();
      if (role === 'guest') {
        this.addSystem(`You joined ${other?.displayName ?? 'the'} watch party`);
        this.startPeer(false); // wait for the host's offer
      } else if (other?.connected) {
        this.startPeer(true);
      }
      void this.applyJoinDevicePrefs();
    } catch (err) {
      this.fail(err, 'join');
    }
  }

  /** Graceful leave. As host this ends the party for everyone. */
  async leave(): Promise<void> {
    this.channel.send('BYE', {});
    this.signaling?.leave();
    this.teardown();
    this.forgetRoom();
    await Promise.all([this.deps.media.disableCamera(), this.deps.media.disableMic()]);
    this.set({ phase: 'ended', endedReason: 'left' });
  }

  /** Back to the home screen after the party ended or failed. */
  backToHome(): void {
    this.teardown();
    this.forgetRoom();
    this.reset({ phase: 'idle', role: null });
  }

  /** Recover after a connection failure. */
  retry(automatic = false): void {
    if (!this.signaling || this.snap.signaling === 'closed') {
      // Signaling gone: resume the room with our session token on a fresh socket, keeping chat.
      if (this.snap.roomId && this.sessionToken && this.snap.role) {
        void this.resume(
          {
            roomId: this.snap.roomId,
            sessionToken: this.sessionToken,
            role: this.snap.role,
            displayName: this.snap.selfName,
            inviteUrl: this.snap.inviteUrl,
          },
          this.snap.chat,
          automatic || this.snap.everConnected,
        );
      }
      return;
    }
    this.set({ error: null, phase: this.snap.peer ? 'connecting' : 'waiting' });
    if (this.snap.role === 'host') {
      if (this.snap.peer) this.startPeer(true);
    } else {
      // Rejoining makes the host probe the connection and reset it if it is dead.
      this.startPeer(false);
      this.signaling.forceReconnect();
    }
  }

  dispose(): void {
    this.teardown();
    for (const d of this.disposers.splice(0)) d();
    this.listeners.clear();
  }

  // ---------------------------------------------------------------------------
  // User actions
  // ---------------------------------------------------------------------------

  sendChat(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    const id = shortId();
    const open = this.channel.currentState === 'open';
    this.channel.send('CHAT_MESSAGE', { text: trimmed.slice(0, 2000) }, { queue: true, id });
    this.pushChat({
      kind: 'message',
      id,
      from: 'self',
      name: this.snap.selfName,
      text: trimmed.slice(0, 2000),
      ts: this.now(),
      status: open ? 'sent' : 'sending',
    });
  }

  async toggleCamera(): Promise<void> {
    const media = this.deps.media;
    if (media.snapshot.camera === 'on') await media.disableCamera();
    else if (media.snapshot.camera === 'off') await media.enableCamera();
  }

  /** off → on, on → muted, muted → on. */
  async toggleMic(): Promise<void> {
    const media = this.deps.media;
    const state = media.snapshot.mic;
    if (state === 'off') await media.enableMic();
    else if (state === 'on') media.setMicMuted(true);
    else if (state === 'muted') media.setMicMuted(false);
  }

  async turnMicOff(): Promise<void> {
    await this.deps.media.disableMic();
  }

  async attachActiveTab(): Promise<'attached' | 'not-supported' | 'no-video' | 'denied' | 'failed'> {
    return this.deps.player.attachActiveTab();
  }

  async openYouTube(url?: string): Promise<void> {
    await this.deps.player.openYouTube(url);
  }

  openPeerVideo(snapshot: PlaybackSnapshot): void {
    this.deps.player.openVideo(snapshot, snapshot.time, true);
  }

  /** "Sync this tab instead?" was declined for this tab and address. */
  dismissSuggestion(): void {
    const tab = this.deps.player.currentActiveTab;
    if (tab) this.dismissedTabs.add(`${tab.id}|${tab.url}`);
    this.updatePlayback();
  }

  resync(): void {
    this.engine.resync();
    this.set({ playback: { ...this.snap.playback, diverged: false } });
  }

  setSharedControls(shared: boolean): void {
    if (this.snap.role !== 'host') return;
    this.engine.setMode(shared ? 'shared' : 'host');
    this.updatePlayback();
    this.addSystem(shared ? 'Shared controls on — both of you can play, pause and seek.' : 'Only you can control playback now.');
  }

  /** Applies new preferences (ICE servers take effect on the next connection). */
  setPreferences(prefs: Preferences): void {
    this.prefs = prefs;
    this.engine.thresholds.ignoreBelowSec = prefs.ignoreDriftBelowSec;
    this.engine.thresholds.seekAboveSec = prefs.seekDriftAboveSec;
    if (this.snap.phase === 'idle') this.set({ selfName: prefs.displayName });
  }

  /** Short, auto-dismissing message from the UI layer. */
  notify(text: string, tone: 'info' | 'warn' = 'info'): void {
    this.toast(text, tone);
  }

  dismissToast(): void {
    this.set({ toast: null });
  }

  dismissError(): void {
    this.deps.media.clearError();
  }

  // ---------------------------------------------------------------------------
  // Signaling
  // ---------------------------------------------------------------------------

  private newSignaling(): SignalingClient {
    this.signaling?.close();
    const signaling = this.deps.createSignaling?.() ?? new SignalingClient({ baseUrl: this.deps.signalingUrl });
    this.signaling = signaling;
    const off = signaling.subscribe((ev) => {
      if (this.signaling !== signaling) return;
      if (ev.kind === 'status') {
        this.set({ signaling: ev.status });
        this.updatePhase();
      }
      else if (ev.kind === 'message') this.onSignal(ev.message);
      else if (ev.kind === 'fatal') this.onSignalingFatal(ev.code, ev.reason);
    });
    this.disposers.push(off);
    return signaling;
  }

  private onSignal(msg: ServerMessage): void {
    switch (msg.type) {
      case 'PARTICIPANT_JOINED': {
        const incoming = this.toPeerInfo(msg.participant);
        const existing = this.snap.peer;
        const isNew = !existing || existing.id !== incoming.id;
        // Keep known camera/mic state for a returning participant.
        const base = isNew ? incoming : existing;
        this.set({ peer: { ...base, name: incoming.name, signalingConnected: true } });
        if (isNew) this.addSystem(`${incoming.name} joined`);
        if (this.snap.role === 'host') {
          if (isNew || !msg.rejoined) this.startPeer(Boolean(this.peerSession));
          else void this.ensurePeerAlive();
        }
        return;
      }
      case 'PARTICIPANT_PRESENCE':
        if (this.snap.peer?.id === msg.participantId) {
          this.set({ peer: { ...this.snap.peer, signalingConnected: msg.connected } });
          this.updatePhase();
        }
        return;
      case 'PARTICIPANT_LEFT': {
        if (this.snap.peer?.id !== msg.participantId) return;
        const name = this.snap.peer.name;
        this.closePeer();
        this.set({ peer: null, phase: this.snap.role === 'host' ? 'waiting' : this.snap.phase });
        this.addSystem(msg.reason === 'left' ? `${name} left the watch party` : `${name} lost connection`, 'warn');
        return;
      }
      case 'ROOM_JOINED':
        // Our own signaling reconnect completed: take the fresh ICE servers (e.g. TURN
        // credentials added or rotated since we joined), then rebuild the link if needed.
        this.serverIceServers = msg.iceServers;
        if (this.pendingRebuild) {
          this.pendingRebuild = false;
          if (this.snap.role === 'host' && this.snap.peer) this.startPeer(true);
          else if (this.snap.role === 'guest') this.startPeer(false);
        } else if (msg.resumed) void this.ensurePeerAlive();
        return;
      case 'OFFER':
        void this.onRemoteOffer(msg.sdp, msg.reset);
        return;
      case 'ANSWER':
        void this.peerSession?.handleDescription('answer', msg.sdp).catch(() => this.peerSession?.restartIce());
        return;
      case 'ICE_CANDIDATE':
        void this.peerSession?.handleCandidate(msg.candidate);
        return;
      case 'RELAY':
        if (msg.from === this.snap.peer?.id) this.channel.receive(msg.data);
        return;
      case 'ROOM_ENDED':
        this.end(msg.reason);
        return;
      case 'ERROR':
        if (msg.code === 'RATE_LIMITED') this.toast('Slow down — too many requests.', 'warn');
        return;
      default:
        return;
    }
  }

  private onSignalingFatal(code: number, reason: string): void {
    if (this.snap.phase === 'ended' || this.snap.phase === 'idle') return;
    if (code === 4000) {
      this.end('expired');
      return;
    }
    if (code === 4001) {
      // Another side panel took over this session (e.g. a second window).
      this.teardown();
      this.set({
        phase: 'failed',
        error: {
          code: 'REPLACED',
          title: 'Opened somewhere else',
          message: 'This watch party was opened in another window. Close this panel or rejoin here.',
          canRetry: true,
        },
      });
      return;
    }
    if (this.snap.peerConnection === 'connected') {
      // P2P keeps working without signaling; reconnect signaling quietly in the background.
      this.signaling = null;
      this.set({ signaling: 'closed' });
      this.retrySignalingLater();
      return;
    }
    if (this.snap.everConnected) {
      this.signaling = null;
      this.set({ signaling: 'closed' });
      this.scheduleRecovery();
      return;
    }
    this.set({
      phase: 'failed',
      error: {
        code: 'SIGNALING_LOST',
        title: 'Connection lost',
        message: reason || 'We lost the connection to the watch party service. Check your internet connection.',
        canRetry: true,
      },
    });
  }

  /** Re-establishes signaling (for future repairs) without touching a working call. */
  private retrySignalingLater(): void {
    setTimeout(() => {
      if (this.signaling || !this.snap.roomId || !this.sessionToken || this.snap.phase === 'ended') return;
      const signaling = this.newSignaling();
      signaling
        .joinRoom(this.snap.roomId, { sessionToken: this.sessionToken }, this.snap.selfName)
        .catch(() => {
          if (this.signaling === signaling) {
            this.signaling = null;
            this.retrySignalingLater();
          }
        });
    }, 10_000);
  }

  // ---------------------------------------------------------------------------
  // Peer connection
  // ---------------------------------------------------------------------------

  private startPeer(reset: boolean): void {
    const role = this.snap.role;
    if (!role) return;
    this.closePeer();
    const prefs = this.prefs;
    const session = new PeerSession({
      role,
      reset,
      iceServers: buildIceServers(prefs, this.serverIceServers as RTCIceServer[]),
      iceTransportPolicy: prefs.forceRelay ? 'relay' : 'all',
      signal: (m) => this.signaling?.send(m),
      RTCPeerConnectionImpl: this.deps.RTCPeerConnectionImpl,
      MediaStreamImpl: this.deps.MediaStreamImpl,
      connectTimeoutMs: this.deps.connectTimeoutMs,
    });
    this.peerSession = session;
    session.subscribe((e) => this.onPeerEvent(session, e));
    if (role === 'host') void this.deps.media.attachSenders({ audio: session.audioSender, video: session.videoSender });
    this.set({
      phase:
        this.snap.phase === 'creating' || this.snap.phase === 'joining'
          ? this.snap.phase
          : this.serverFallback && this.snap.phase === 'connected'
            ? 'connected'
            : 'connecting',
      peerConnection: 'new',
      remoteStream: session.remoteStream,
      route: null,
      error: null,
    });
  }

  private async onRemoteOffer(sdp: string, reset: boolean): Promise<void> {
    if (this.snap.role !== 'guest' && !this.peerSession) return;
    if (!this.peerSession || reset) this.startPeer(false);
    const session = this.peerSession!;
    try {
      await session.handleDescription('offer', sdp);
      if (this.snap.role === 'guest') {
        await this.deps.media.attachSenders({ audio: session.audioSender, video: session.videoSender });
      }
    } catch {
      session.restartIce();
    }
  }

  private onPeerEvent(session: PeerSession, e: PeerSessionEvent): void {
    if (session !== this.peerSession) return;
    switch (e.kind) {
      case 'datachannel':
        this.channel.attach(e.channel);
        return;
      case 'remote-stream':
        this.set({ remoteStream: e.stream });
        return;
      case 'state':
        this.set({ peerConnection: e.state });
        this.updatePhase();
        if (e.state === 'disconnected') this.toast('Connection unstable — reconnecting…', 'warn');
        return;
      case 'route':
        this.set({ route: e.route });
        return;
      case 'ice-restart':
        this.set({ phase: this.snap.phase === 'connected' ? 'connecting' : this.snap.phase });
        return;
      case 'failed':
        // No direct path (VPN, strict NAT, lag). Keep the party going through the server and
        // keep trying the direct connection in the background.
        this.lastFailureExplanation = explainIceFailure(e.diagnostics);
        this.enableServerFallback();
        this.schedulePeerRetry();
        return;
    }
  }

  /**
   * Automatic repair after the P2P link died (lag, Wi-Fi switch, sleep). Rebuilds the connection
   * with backoff while the room exists; the room UI stays up with a "Reconnecting" state.
   */
  private scheduleRecovery(): void {
    if (this.recoveryTimer || this.snap.phase === 'ended' || this.snap.phase === 'idle') return;
    const delay = Math.min(15_000, 1500 * 2 ** this.recoveryAttempts);
    this.recoveryAttempts++;
    this.set({ phase: 'connecting' });
    this.toast('Connection dropped. Reconnecting automatically…', 'warn');
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = null;
      if (this.snap.phase === 'connected' || this.snap.phase === 'ended' || this.snap.phase === 'idle') return;
      if (!this.signaling || this.snap.signaling === 'closed') {
        this.retry(true);
        return;
      }
      if (!this.snap.peer) return; // friend is away; their return triggers a fresh connection
      if (this.snap.role === 'host') this.startPeer(true);
      else {
        // Rejoining makes the host probe the link and rebuild it.
        this.startPeer(false);
        this.signaling.forceReconnect();
      }
      // If this attempt also fails, PeerSession reports again and we back off further.
      this.recoveryCheckTimer = setTimeout(() => {
        if (this.snap.phase !== 'connected' && this.snap.everConnected) this.scheduleRecovery();
      }, 20_000);
    }, delay);
  }

  /** Chat and sync through the signaling server while no direct connection is possible. */
  private enableServerFallback(): void {
    if (this.serverFallback) return;
    this.serverFallback = true;
    this.channel.setFallback((text) => this.serverFallback && Boolean(this.signaling?.send({ type: 'RELAY', data: text })));
    this.addSystem(
      `No direct connection (a VPN or a strict network is blocking it). Chat and sync continue through the server; the video call resumes when a direct connection works. ${
        this.snap.role === 'host' ? 'Retrying automatically.' : ''
      }`.trim(),
      'warn',
    );
    this.updatePhase();
  }

  /** While on the server path, the host retries a direct connection every minute. */
  private schedulePeerRetry(): void {
    if (this.peerRetryTimer || this.snap.role !== 'host') return;
    this.peerRetryTimer = setTimeout(() => {
      this.peerRetryTimer = null;
      if (!this.serverFallback || !this.snap.peer || this.snap.phase === 'ended' || this.snap.phase === 'idle') return;
      // Rejoin signaling first so the attempt uses fresh ICE/TURN servers.
      this.pendingRebuild = true;
      if (this.signaling) this.signaling.forceReconnect();
      else this.startPeer(true);
    }, 60_000);
  }

  /** "Reconnect" button: rebuild the direct connection now (and signaling if it is gone). */
  reconnect(): void {
    if (!this.signaling || this.snap.signaling === 'closed') {
      this.retry(true);
      return;
    }
    if (!this.snap.peer) return;
    this.toast('Reconnecting…', 'info');
    // Rejoin signaling (fresh ICE/TURN servers), then rebuild the peer connection.
    this.pendingRebuild = true;
    this.signaling.forceReconnect();
  }

  /** Probes the data channel; resets the peer connection if the other side does not answer. */
  private async ensurePeerAlive(): Promise<void> {
    if (!this.snap.peer) return;
    const alive =
      this.peerSession && this.snap.peerConnection === 'connected' && this.channel.currentState === 'open'
        ? await this.probe(2500)
        : false;
    if (alive) return;
    if (this.snap.role === 'host') this.startPeer(true);
    // Guest: the host will send a reset offer when it notices.
  }

  private probe(timeoutMs: number): Promise<boolean> {
    const t0 = this.now() + Math.random(); // unique key
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.probeResolvers.delete(t0);
        resolve(false);
      }, timeoutMs);
      this.probeResolvers.set(t0, (ok) => {
        clearTimeout(timer);
        resolve(ok);
      });
      this.channel.send('HEARTBEAT', { t0 });
    });
  }

  private closePeer(): void {
    this.deps.media.detachSenders();
    this.channel.detach();
    this.peerSession?.close();
    this.peerSession = null;
    this.stopHeartbeat();
    this.set({ peerConnection: 'none', remoteStream: null, route: null });
  }

  // ---------------------------------------------------------------------------
  // Data channel
  // ---------------------------------------------------------------------------

  private onChannelState(state: ChannelState): void {
    this.set({ channel: state });
    if (state === 'open') {
      this.sendStatus();
      this.engine.onPeerReady();
      this.startHeartbeat();
      // Messages queued while disconnected were just flushed.
      this.set({
        chat: this.snap.chat.map((c) => (c.kind === 'message' && c.status === 'sending' ? { ...c, status: 'sent' } : c)),
      });
    } else if (!this.serverFallback) {
      this.stopHeartbeat();
    }
    this.updatePhase();
  }

  private onPeerMessage(m: AnyPeerMessage): void {
    switch (m.type) {
      case 'CHAT_MESSAGE':
        this.channel.send('CHAT_ACK', { messageId: m.id });
        this.pushChat({
          kind: 'message',
          id: m.id,
          from: 'peer',
          name: this.snap.peer?.name ?? 'Friend',
          text: m.payload.text,
          ts: this.now(),
          status: 'delivered',
        });
        return;
      case 'CHAT_ACK':
        this.set({
          chat: this.snap.chat.map((c) =>
            c.kind === 'message' && c.id === m.payload.messageId ? { ...c, status: 'delivered' } : c,
          ),
        });
        return;
      case 'PARTICIPANT_STATUS':
        if (!this.snap.peer) return;
        this.set({
          peer: {
            ...this.snap.peer,
            name: m.payload.displayName,
            camera: m.payload.camera,
            mic: m.payload.mic,
            playerAttached: m.payload.playerAttached,
          },
        });
        return;
      case 'HEARTBEAT':
        this.channel.send('HEARTBEAT_ACK', { t0: m.payload.t0, t1: this.now() });
        return;
      case 'HEARTBEAT_ACK': {
        this.engine.clock.addSample(m.payload.t0, m.payload.t1, this.now());
        const resolver = this.probeResolvers.get(m.payload.t0);
        if (resolver) {
          this.probeResolvers.delete(m.payload.t0);
          resolver(true);
        }
        return;
      }
      case 'BYE':
        return; // signaling delivers PARTICIPANT_LEFT / ROOM_ENDED
      case 'HOST_CHANGED':
        return; // reserved for multi-party; host is fixed in v1
      default:
        this.engine.handleRemote(m);
        this.updatePlayback();
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    const beat = () => this.channel.send('HEARTBEAT', { t0: this.now() });
    beat();
    this.heartbeatTimer = setInterval(beat, 3000);
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }

  private scheduleStatus(): void {
    if (this.statusTimer) clearTimeout(this.statusTimer);
    this.statusTimer = setTimeout(() => this.sendStatus(), 50);
  }

  private sendStatus(): void {
    const media = this.deps.media.snapshot;
    const name = this.snap.selfName || 'Friend';
    this.channel.send('PARTICIPANT_STATUS', {
      displayName: name,
      camera: media.camera === 'on' ? 'on' : 'off',
      mic: media.mic === 'on' ? 'on' : media.mic === 'muted' ? 'muted' : 'off',
      playerAttached: this.deps.player.isAttached(),
    });
  }

  // ---------------------------------------------------------------------------
  // Player / sync
  // ---------------------------------------------------------------------------

  private onPlayerEvent(e: PlayerBridgeEvent): void {
    switch (e.kind) {
      case 'attached':
        this.updatePlayback();
        this.sendStatus();
        if (e.tabId !== null) this.engine.onPlayerAttached();
        return;
      case 'event':
        this.engine.handleLocalEvent(e.event);
        if (e.event.kind === 'play') this.set({ playback: { ...this.snap.playback, playBlocked: false } });
        this.updatePlayback();
        return;
      case 'snapshot':
        this.updatePlayback();
        return;
      case 'active-tab':
        this.updatePlayback();
        return;
      case 'play-blocked':
        this.set({ playback: { ...this.snap.playback, playBlocked: true } });
        this.toast('Click play on YouTube once — Chrome blocked autoplay in that tab.', 'warn');
        return;
    }
  }

  private onSyncNotice(n: SyncNotice): void {
    const peer = this.snap.peer?.name ?? 'Your friend';
    switch (n.kind) {
      case 'peer-action': {
        const t = formatTime(n.snapshot.time);
        const text =
          n.action === 'play'
            ? `${peer} started playing`
            : n.action === 'pause'
              ? `${peer} paused at ${t}`
              : n.action === 'seek'
                ? `${peer} jumped to ${t}`
                : n.action === 'rate'
                  ? `${peer} set speed to ${n.snapshot.rate}×`
                  : `${peer} is now watching ${n.snapshot.title ? `“${n.snapshot.title}”` : 'a new video'}`;
        this.addSystem(text);
        return;
      }
      case 'control-blocked': {
        const now = this.now();
        if (now - this.lastBlockedToastAt > 4000) {
          this.lastBlockedToastAt = now;
          this.toast(`${peer} controls playback. Ask them to turn on shared controls.`, 'info');
        }
        return;
      }
      case 'peer-ad':
        if (n.ad) this.addSystem(`An ad is playing for ${peer}. Your video is paused until it ends, then you both continue together.`);
        else this.addSystem(`${peer}'s ad finished. Continuing together.`);
        return;
      case 'need-player':
        this.addSystem(`${peer} is watching on ${platformName(n.snapshot.platform, n.snapshot.url)}.`, 'info', {
          label: 'Watch along',
          type: 'open-video',
          snapshot: n.snapshot,
        });
        return;
      case 'mode-changed':
        this.addSystem(n.mode === 'shared' ? `${peer} turned on shared controls — you can control playback too.` : `${peer} controls playback.`);
        this.updatePlayback();
        return;
      case 'diverged':
        if (n.diverged) {
          this.addSystem(`You're watching a different video than ${peer}. Sync is paused.`, 'warn', {
            label: 'Back to their video',
            type: 'resync',
          });
        }
        this.updatePlayback();
        return;
    }
  }

  private computeSuggestion(): RoomSnapshot['playback']['suggestion'] {
    const player = this.deps.player;
    const tab = player.currentActiveTab;
    const inRoom = ['waiting', 'connecting', 'connected'].includes(this.snap.phase);
    if (!inRoom || !tab?.url) return null;
    if (!/^https?:\/\//.test(tab.url) || tab.url.startsWith(new URL(this.deps.signalingUrl).origin)) return null;
    if (this.dismissedTabs.has(`${tab.id}|${tab.url}`)) return null;
    const site = anySiteForUrl(tab.url);
    if (!site) return null;
    const builtIn = Boolean(siteForUrl(tab.url));
    if (player.boundTabId != null) {
      // Bound to one tab: built-in sites attach on their own; with website access, other sites
      // are injected automatically. Ask only when a new site needs the one-time access.
      if (builtIn || player.isConnected || player.hasWebsiteAccess) return null;
    } else if (tab.id === player.attachedTabId) {
      return null;
    }
    return { tabId: tab.id, site: site.name, title: tab.title, builtIn };
  }

  private updatePlayback(): void {
    const local = this.deps.player.isAttached() ? this.deps.player.getSnapshot() : null;
    // Guest: how far we are from the host. Host: how far the guest is from us (the host is the clock).
    const drift = this.snap.role === 'host' ? this.engine.peerDrift() : this.engine.currentDrift();
    this.set({
      playback: {
        ...this.snap.playback,
        attachedTabId: this.deps.player.attachedTabId,
        local,
        peer: this.engine.peerPlayback,
        mode: this.engine.mode,
        canControl: this.engine.canControl,
        diverged: this.engine.isDiverged,
        drift: drift === null ? null : Math.round(drift * 100) / 100,
        suggestion: this.computeSuggestion(),
      },
    });
  }

  private startTicking(): void {
    if (this.tickTimer) return;
    let n = 0;
    this.tickTimer = setInterval(() => {
      this.engine.tick();
      if (++n % 2 === 0) this.updatePlayback();
    }, 500);
  }

  // ---------------------------------------------------------------------------
  // Helpers
  // ---------------------------------------------------------------------------

  private async applyJoinDevicePrefs(): Promise<void> {
    const prefs = this.prefs;
    const media = this.deps.media;
    media.setPreferredDevices(prefs.cameraDeviceId, prefs.micDeviceId);
    if (prefs.joinWithMic && media.snapshot.mic === 'off') await media.enableMic();
    if (prefs.joinWithCamera && media.snapshot.camera === 'off') await media.enableCamera();
  }

  private updatePhase(): void {
    const { phase, peerConnection, channel, peer, signaling } = this.snap;
    if (phase === 'ended' || phase === 'idle' || phase === 'failed') return;
    const direct = peerConnection === 'connected' && channel === 'open';
    const server = !direct && this.serverFallback && Boolean(peer) && signaling === 'open';
    if (direct && this.serverFallback) {
      this.serverFallback = false;
      if (this.peerRetryTimer) clearTimeout(this.peerRetryTimer);
      this.peerRetryTimer = null;
      this.addSystem('Direct connection restored. The video call is back.');
    }
    if (direct || server) {
      const link = direct ? 'direct' : 'server';
      if (phase !== 'connected') {
        this.set({ phase: 'connected', error: null, everConnected: true, link });
        this.recoveryAttempts = 0;
        if (this.recoveryCheckTimer) clearTimeout(this.recoveryCheckTimer);
        this.recoveryCheckTimer = null;
        this.addSystem(`Connected with ${peer?.name ?? 'your friend'}`);
        if (server) {
          // The data channel never opened: start status/sync/heartbeats over the server path.
          this.sendStatus();
          this.engine.onPeerReady();
          this.startHeartbeat();
        }
      } else if (this.snap.link !== link) {
        this.set({ link });
        if (server) {
          this.sendStatus();
          this.startHeartbeat();
        }
      }
    } else if (phase === 'connected') {
      this.set({ phase: 'connecting', link: null });
    }
  }

  private end(reason: EndReason): void {
    this.teardown();
    this.forgetRoom();
    void this.deps.media.disableCamera();
    void this.deps.media.disableMic();
    this.set({ phase: 'ended', endedReason: reason });
  }

  private fail(err: unknown, during: 'create' | 'join'): void {
    const code = err instanceof SignalingError ? err.code : 'UNKNOWN';
    const messages: Record<string, [string, string]> = {
      ROOM_NOT_FOUND: ['Watch party not found', 'This watch party has expired or the host closed it. Ask for a new link.'],
      ROOM_ENDED: ['Watch party ended', 'The host has ended this watch party.'],
      ROOM_FULL: ['Watch party is full', 'This watch party already has two people.'],
      INVALID_INVITE: ['Invalid invitation', 'This invitation link is not valid. Ask your friend to send it again.'],
      INVITE_EXPIRED: ['Invitation expired', 'Ask your friend to create a new watch party.'],
      INVALID_SESSION: ['Session expired', 'Your place in this watch party expired. Use the invitation link to join again.'],
      RATE_LIMITED: ['Too many attempts', 'Wait a minute and try again.'],
      CONNECT_FAILED: ['Cannot reach the service', 'Could not reach the watch party service. Check your internet connection.'],
      CONNECT_TIMEOUT: ['Cannot reach the service', 'The watch party service did not respond. Check your internet connection.'],
    };
    const [title, message] = messages[code] ?? [
      during === 'create' ? 'Could not create a watch party' : 'Could not join',
      (err as Error)?.message || 'Something went wrong.',
    ];
    const recoverable = ['CONNECT_FAILED', 'CONNECT_TIMEOUT', 'TIMEOUT', 'RATE_LIMITED', 'UNKNOWN', 'CLOSED'].includes(code);
    this.teardown();
    if (recoverable && this.snap.everConnected) {
      // Network still down while repairing an existing party: keep trying.
      this.set({ signaling: 'closed' });
      this.scheduleRecovery();
      return;
    }
    if (!recoverable) this.forgetRoom();
    this.set({ phase: 'failed', error: { code, title, message, canRetry: recoverable && during === 'join' } });
  }

  private teardown(): void {
    this.closePeer();
    this.signaling?.close();
    this.signaling = null;
    if (this.tickTimer) clearInterval(this.tickTimer);
    this.tickTimer = null;
    if (this.statusTimer) clearTimeout(this.statusTimer);
    this.statusTimer = null;
    if (this.recoveryTimer) clearTimeout(this.recoveryTimer);
    if (this.recoveryCheckTimer) clearTimeout(this.recoveryCheckTimer);
    if (this.peerRetryTimer) clearTimeout(this.peerRetryTimer);
    this.recoveryTimer = null;
    this.recoveryCheckTimer = null;
    this.peerRetryTimer = null;
    this.serverFallback = false;
    for (const r of this.probeResolvers.values()) r(false);
    this.probeResolvers.clear();
  }

  /** Forget the active room (it ended or we left), so a panel reload does not try to resume it. */
  private forgetRoom(): void {
    void this.deps.persist?.(null);
  }

  private reset(patch: Partial<RoomSnapshot>): void {
    this.teardown();
    this.sessionToken = null;
    this.serverIceServers = [];
    this.engine.clock.reset();
    this.set({
      phase: 'idle',
      role: null,
      roomId: null,
      inviteUrl: null,
      selfId: null,
      peer: null,
      signaling: 'idle',
      peerConnection: 'none',
      channel: 'none',
      route: null,
      remoteStream: null,
      chat: [],
      error: null,
      endedReason: null,
      toast: null,
      everConnected: false,
      link: null,
      ...patch,
    });
  }

  private toPeerInfo(p: Participant): PeerInfo {
    return {
      id: p.id,
      name: p.displayName,
      role: p.role,
      signalingConnected: p.connected,
      camera: 'off',
      mic: 'off',
      playerAttached: false,
    };
  }

  private addSystem(text: string, tone: 'info' | 'warn' = 'info', action?: Extract<ChatItem, { kind: 'system' }>['action']): void {
    this.pushChat({ kind: 'system', id: shortId(), text, ts: this.now(), tone, ...(action ? { action } : {}) });
  }

  private pushChat(item: ChatItem): void {
    const chat = [...this.snap.chat, item];
    if (chat.length > MAX_CHAT_ITEMS) chat.splice(0, chat.length - MAX_CHAT_ITEMS);
    this.set({ chat });
  }

  private toast(text: string, tone: 'info' | 'warn'): void {
    this.set({ toast: { id: shortId(), text, tone } });
  }

  private set(patch: Partial<RoomSnapshot>): void {
    this.snap = { ...this.snap, ...patch };
    for (const l of [...this.listeners]) l();
  }
}

/** Plain-language explanation of why the direct connection failed, from ICE diagnostics. */
export function explainIceFailure(d: import('../webrtc/peer-session').IceDiagnostics): string {
  const parts: string[] = [];
  if (d.local.srflx === 0 && d.local.relay === 0) {
    parts.push('Your network did not reveal a public address (a firewall or VPN may be blocking it).');
  }
  if (d.remote.host + d.remote.srflx + d.remote.relay === 0) {
    parts.push("No network details arrived from your friend's side.");
  } else if (d.remote.srflx === 0 && d.remote.relay === 0) {
    parts.push("Your friend's network did not reveal a public address.");
  }
  if (!parts.length) parts.push('Both networks were reachable, but they refused a direct connection (common on mobile data, hotspots and shared broadband).');
  parts.push(
    d.relayConfigured
      ? 'Even the relay (TURN) could not be reached; check that the networks allow it.'
      : 'A relay (TURN server) fixes this by passing the call through a server when a direct path is blocked.',
  );
  return parts.join(' ');
}
