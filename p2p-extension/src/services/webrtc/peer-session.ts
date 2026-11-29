/**
 * One RTCPeerConnection between the two participants.
 *
 * - Audio and video transceivers are negotiated up front as `sendrecv` with no tracks, so
 *   cameras and microphones can be turned on/off later with RTCRtpSender.replaceTrack()
 *   and no renegotiation. The connection never depends on devices being enabled.
 * - "Perfect negotiation": the host is impolite, the guest polite. Glare (both sides
 *   offering, e.g. during ICE restarts) resolves deterministically.
 * - Trickle ICE: candidates are forwarded as they are gathered and buffered on the
 *   receiving side until the remote description is set.
 * - ICE restart on `failed`, or when `disconnected` persists.
 */
import type { IceCandidatePayload, Role } from '../../../shared/signaling';

export type PeerSignal =
  | { type: 'OFFER'; sdp: string; reset?: boolean }
  | { type: 'ANSWER'; sdp: string }
  | { type: 'ICE_CANDIDATE'; candidate: IceCandidatePayload };

export type PeerConnectionState = RTCPeerConnectionState;

export type PeerSessionEvent =
  | { kind: 'state'; state: PeerConnectionState }
  | { kind: 'datachannel'; channel: RTCDataChannel }
  | { kind: 'remote-stream'; stream: MediaStream }
  | { kind: 'route'; route: 'direct' | 'relay' | 'unknown' }
  | { kind: 'ice-restart'; attempt: number }
  | { kind: 'failed'; reason: 'timeout' | 'ice-failed'; diagnostics: IceDiagnostics };

/** Which kinds of network paths each side found (helps explain connection failures). */
export interface IceDiagnostics {
  local: CandidateKinds;
  remote: CandidateKinds;
  relayConfigured: boolean;
}
export interface CandidateKinds {
  host: number;
  srflx: number;
  relay: number;
}

function candidateKind(candidate: string): keyof CandidateKinds | null {
  const m = / typ (host|srflx|prflx|relay)/.exec(candidate);
  if (!m) return null;
  return m[1] === 'prflx' ? 'srflx' : (m[1] as keyof CandidateKinds);
}

export interface PeerSessionOptions {
  role: Role;
  iceServers: RTCIceServer[];
  signal: (message: PeerSignal) => void;
  /** First offer marks the session as a reset so the remote side discards an old connection. */
  reset?: boolean;
  RTCPeerConnectionImpl?: typeof RTCPeerConnection;
  MediaStreamImpl?: typeof MediaStream;
  connectTimeoutMs?: number;
  disconnectGraceMs?: number;
  maxIceRestarts?: number;
  iceTransportPolicy?: RTCIceTransportPolicy;
}

export const DATA_CHANNEL_LABEL = 'watch-party';

export class PeerSession {
  readonly pc: RTCPeerConnection;
  readonly polite: boolean;
  readonly remoteStream: MediaStream;
  private readonly listeners = new Set<(e: PeerSessionEvent) => void>();
  private makingOffer = false;
  private ignoreOffer = false;
  private isSettingRemoteAnswerPending = false;
  private pendingCandidates: IceCandidatePayload[] = [];
  private sentReset: boolean;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private disconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private iceRestarts = 0;
  private closed = false;
  private everConnected = false;
  private readonly diag = {
    local: { host: 0, srflx: 0, relay: 0 },
    remote: { host: 0, srflx: 0, relay: 0 },
    relayConfigured: false,
  };
  audioTransceiver: RTCRtpTransceiver | null = null;
  videoTransceiver: RTCRtpTransceiver | null = null;

  constructor(private readonly options: PeerSessionOptions) {
    const PC = options.RTCPeerConnectionImpl ?? RTCPeerConnection;
    const MS = options.MediaStreamImpl ?? MediaStream;
    this.polite = options.role === 'guest';
    this.sentReset = !options.reset;
    this.remoteStream = new MS();
    this.diag.relayConfigured = options.iceServers.some((server) =>
      (Array.isArray(server.urls) ? server.urls : [server.urls]).some((u) => /^turns?:/.test(u)),
    );
    this.pc = new PC({
      iceServers: options.iceServers,
      iceTransportPolicy: options.iceTransportPolicy ?? 'all',
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
    });

    this.pc.onicecandidate = ({ candidate }) => {
      if (!candidate) return;
      const json = candidate.toJSON();
      const kind = candidateKind(json.candidate ?? '');
      if (kind) this.diag.local[kind]++;
      this.options.signal({
        type: 'ICE_CANDIDATE',
        candidate: {
          candidate: json.candidate ?? '',
          sdpMid: json.sdpMid ?? null,
          sdpMLineIndex: json.sdpMLineIndex ?? null,
          usernameFragment: json.usernameFragment ?? null,
        },
      });
    };

    this.pc.onnegotiationneeded = () => void this.makeOffer();

    this.pc.ontrack = ({ track, transceiver }) => {
      if (!this.remoteStream.getTracks().includes(track)) this.remoteStream.addTrack(track);
      if (track.kind === 'audio' && !this.audioTransceiver) this.audioTransceiver = transceiver;
      if (track.kind === 'video' && !this.videoTransceiver) this.videoTransceiver = transceiver;
      this.emit({ kind: 'remote-stream', stream: this.remoteStream });
    };

    this.pc.ondatachannel = ({ channel }) => {
      if (channel.label === DATA_CHANNEL_LABEL) this.emit({ kind: 'datachannel', channel });
    };

    this.pc.onconnectionstatechange = () => this.onConnectionState();
    this.pc.oniceconnectionstatechange = () => {
      // Some browsers only report failure on the ICE state.
      if (this.pc.iceConnectionState === 'failed') this.restartIce();
    };

    if (!this.polite) {
      // Host defines the session shape: audio + video + data channel.
      this.audioTransceiver = this.pc.addTransceiver('audio', { direction: 'sendrecv' });
      this.videoTransceiver = this.pc.addTransceiver('video', { direction: 'sendrecv' });
      const channel = this.pc.createDataChannel(DATA_CHANNEL_LABEL, { ordered: true });
      // Emit asynchronously so subscribers attached right after construction see it.
      queueMicrotask(() => this.emit({ kind: 'datachannel', channel }));
    }

    this.connectTimer = setTimeout(() => {
      if (!this.everConnected && !this.closed) this.emit({ kind: 'failed', reason: 'timeout', diagnostics: this.diagnostics });
    }, options.connectTimeoutMs ?? 30_000);
  }

  subscribe(listener: (e: PeerSessionEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  get audioSender(): RTCRtpSender | null {
    return this.audioTransceiver?.sender ?? null;
  }

  get videoSender(): RTCRtpSender | null {
    return this.videoTransceiver?.sender ?? null;
  }

  /** Handles an OFFER or ANSWER relayed by the signaling server. */
  async handleDescription(type: 'offer' | 'answer', sdp: string): Promise<void> {
    if (this.closed) return;
    const pc = this.pc;
    const readyForOffer =
      !this.makingOffer && (pc.signalingState === 'stable' || this.isSettingRemoteAnswerPending);
    const offerCollision = type === 'offer' && !readyForOffer;
    this.ignoreOffer = !this.polite && offerCollision;
    if (this.ignoreOffer) return;

    this.isSettingRemoteAnswerPending = type === 'answer';
    await pc.setRemoteDescription({ type, sdp }); // polite side rolls back implicitly on collision
    this.isSettingRemoteAnswerPending = false;

    if (type === 'offer') {
      this.adoptTransceivers();
      await pc.setLocalDescription();
      const answer = pc.localDescription;
      if (answer) this.options.signal({ type: 'ANSWER', sdp: answer.sdp });
    }
    await this.flushCandidates();
  }

  get diagnostics(): IceDiagnostics {
    return { local: { ...this.diag.local }, remote: { ...this.diag.remote }, relayConfigured: this.diag.relayConfigured };
  }

  async handleCandidate(candidate: IceCandidatePayload): Promise<void> {
    const kind = candidateKind(candidate.candidate);
    if (kind) this.diag.remote[kind]++;
    if (this.closed) return;
    if (!this.pc.remoteDescription) {
      this.pendingCandidates.push(candidate);
      return;
    }
    await this.addCandidate(candidate);
  }

  /** Restarts ICE (e.g. after a network change). Safe to call from either side. */
  restartIce(): void {
    if (this.closed) return;
    const max = this.options.maxIceRestarts ?? 3;
    if (this.iceRestarts >= max) {
      this.emit({ kind: 'failed', reason: 'ice-failed', diagnostics: this.diagnostics });
      return;
    }
    this.iceRestarts++;
    this.emit({ kind: 'ice-restart', attempt: this.iceRestarts });
    this.pc.restartIce();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.connectTimer) clearTimeout(this.connectTimer);
    if (this.disconnectTimer) clearTimeout(this.disconnectTimer);
    this.pc.onicecandidate = null;
    this.pc.onnegotiationneeded = null;
    this.pc.ontrack = null;
    this.pc.ondatachannel = null;
    this.pc.onconnectionstatechange = null;
    this.pc.oniceconnectionstatechange = null;
    try {
      this.pc.close();
    } catch {
      /* ignore */
    }
    this.listeners.clear();
  }

  /** Reports whether media flows directly or via a TURN relay. */
  async detectRoute(): Promise<'direct' | 'relay' | 'unknown'> {
    try {
      const stats = await this.pc.getStats();
      let pairId: string | undefined;
      stats.forEach((s) => {
        if (s.type === 'transport' && s.selectedCandidatePairId) pairId = s.selectedCandidatePairId;
      });
      const pair = pairId ? stats.get(pairId) : undefined;
      if (!pair) return 'unknown';
      const local = stats.get(pair.localCandidateId);
      const remote = stats.get(pair.remoteCandidateId);
      return local?.candidateType === 'relay' || remote?.candidateType === 'relay' ? 'relay' : 'direct';
    } catch {
      return 'unknown';
    }
  }

  // -------------------------------------------------------------------------

  private async makeOffer(): Promise<void> {
    if (this.closed) return;
    try {
      this.makingOffer = true;
      await this.pc.setLocalDescription();
      const offer = this.pc.localDescription;
      if (offer && offer.type === 'offer') {
        const reset = !this.sentReset;
        this.sentReset = true;
        this.options.signal({ type: 'OFFER', sdp: offer.sdp, ...(reset ? { reset: true } : {}) });
      }
    } catch {
      // A failed offer is retried by the next negotiationneeded / ICE restart.
    } finally {
      this.makingOffer = false;
    }
  }

  /**
   * The guest receives the host's transceivers as `recvonly`. Flip them to `sendrecv`
   * before answering so either side can start sending later with replaceTrack().
   */
  private adoptTransceivers(): void {
    for (const t of this.pc.getTransceivers()) {
      const kind = t.receiver.track?.kind;
      if (t.currentDirection === 'stopped' || (kind !== 'audio' && kind !== 'video')) continue;
      if (t.direction !== 'sendrecv') t.direction = 'sendrecv';
      if (kind === 'audio' && !this.audioTransceiver) this.audioTransceiver = t;
      if (kind === 'video' && !this.videoTransceiver) this.videoTransceiver = t;
    }
  }

  private async flushCandidates(): Promise<void> {
    const queued = this.pendingCandidates.splice(0);
    for (const c of queued) await this.addCandidate(c);
  }

  private async addCandidate(c: IceCandidatePayload): Promise<void> {
    try {
      await this.pc.addIceCandidate({
        candidate: c.candidate,
        sdpMid: c.sdpMid ?? null,
        sdpMLineIndex: c.sdpMLineIndex ?? null,
        usernameFragment: c.usernameFragment ?? null,
      });
    } catch (err) {
      // Candidates for an offer we deliberately ignored are expected to fail.
      if (!this.ignoreOffer) console.debug('[watch-party] addIceCandidate failed', (err as Error).name);
    }
  }

  private onConnectionState(): void {
    const state = this.pc.connectionState;
    this.emit({ kind: 'state', state });
    if (state === 'connected') {
      this.everConnected = true;
      this.iceRestarts = 0;
      if (this.disconnectTimer) clearTimeout(this.disconnectTimer);
      this.disconnectTimer = null;
      void this.detectRoute().then((route) => this.emit({ kind: 'route', route }));
    } else if (state === 'disconnected') {
      // Often transient (Wi-Fi blip). Restart ICE if it does not recover by itself.
      if (this.disconnectTimer) clearTimeout(this.disconnectTimer);
      this.disconnectTimer = setTimeout(() => {
        if (this.pc.connectionState === 'disconnected') this.restartIce();
      }, this.options.disconnectGraceMs ?? 4000);
    } else if (state === 'failed') {
      this.restartIce();
    }
  }

  private emit(event: PeerSessionEvent): void {
    for (const l of [...this.listeners]) l(event);
  }
}
