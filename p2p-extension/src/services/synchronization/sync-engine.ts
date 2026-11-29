/**
 * Playback synchronization engine. Pure logic: no DOM, no Chrome APIs.
 *
 * Model
 * - The host's player is the time reference. It broadcasts PLAYBACK_STATE periodically
 *   and PLAY / PAUSE / SEEK / RATE / VIDEO_CHANGED when the host acts.
 * - In "host" control mode, a guest's own play/pause/seek is reverted to the host's state.
 *   In "shared" mode, either participant's actions are broadcast and applied by the other.
 * - The guest reconciles drift against the host's extrapolated position:
 *     |drift| < ignoreBelowSec            → nothing
 *     ignoreBelowSec … seekAboveSec       → nudge playbackRate ±gentleRateDelta until caught up
 *     > seekAboveSec                      → seek to the host position
 * - Timestamps are converted between clocks with the NTP-style offset from ClockSync,
 *   so network latency is accounted for.
 *
 * Ads (any site)
 * - Ads are not part of the shared timeline. When one participant's ad starts, the other
 *   participant's player is paused where it is ("ad hold"). When the ad ends both continue
 *   together from the title's position — nobody gets thrown back to 0:00 or skips ahead.
 * - If the waiting participant presses play themselves during the hold, the hold is released.
 *
 * Loop prevention (three layers)
 * 1. Adapters suppress DOM events caused by programmatic play/pause/seek/rate.
 * 2. Every peer message has a unique id and duplicates are dropped (PeerChannel).
 * 3. Remote commands are applied, never re-broadcast; reconciliation is skipped for a
 *    settle window after any applied or local command.
 */
import type { PlaybackEvent, PlaybackSnapshot } from '../../types/playback';
import type { Role } from '../../../shared/signaling';
import type { AnyPeerMessage, ControlMode, PeerMessageType, PeerPayload } from '../datachannel/protocol';
import { ClockSync } from './clock-sync';

export interface SyncThresholds {
  ignoreBelowSec: number;
  seekAboveSec: number;
  gentleRateDelta: number;
  settleMs: number;
  broadcastIntervalMs: number;
  maxExtrapolationSec: number;
}

export const DEFAULT_SYNC_THRESHOLDS: SyncThresholds = {
  ignoreBelowSec: 0.3,
  seekAboveSec: 1.0,
  gentleRateDelta: 0.05,
  settleMs: 1500,
  broadcastIntervalMs: 2000,
  maxExtrapolationSec: 60,
};

export interface PlayerControl {
  isAttached(): boolean;
  /** Latest local snapshot, extrapolated to "now" on the local clock. */
  getSnapshot(): PlaybackSnapshot | null;
  play(): void;
  pause(): void;
  seek(seconds: number): void;
  setRate(rate: number): void;
  /**
   * Open the given video (navigate the synced tab or open a new one) starting near `atSeconds`.
   * `userInitiated` is false for automatic follow-ups; players may refuse to open unknown sites then.
   */
  openVideo(snapshot: PlaybackSnapshot, atSeconds: number, userInitiated?: boolean): void;
}

export type SyncAction = 'play' | 'pause' | 'seek' | 'rate' | 'video';

export type SyncNotice =
  | { kind: 'peer-action'; action: SyncAction; snapshot: PlaybackSnapshot }
  | { kind: 'control-blocked' }
  | { kind: 'peer-ad'; ad: boolean }
  | { kind: 'need-player'; snapshot: PlaybackSnapshot }
  | { kind: 'mode-changed'; mode: ControlMode }
  | { kind: 'diverged'; diverged: boolean };

type Send = <T extends PeerMessageType>(type: T, payload: PeerPayload<T>) => void;

interface Reference {
  snapshot: PlaybackSnapshot;
  /** Local-clock time the snapshot corresponds to. */
  atLocal: number;
}

const COMMAND_BY_EVENT = {
  play: 'PLAY',
  pause: 'PAUSE',
  seek: 'SEEK',
  ratechange: 'RATE',
} as const;

const ACTION_BY_COMMAND: Record<'PLAY' | 'PAUSE' | 'SEEK' | 'RATE' | 'VIDEO_CHANGED', SyncAction> = {
  PLAY: 'play',
  PAUSE: 'pause',
  SEEK: 'seek',
  RATE: 'rate',
  VIDEO_CHANGED: 'video',
};

export interface SyncEngineOptions {
  role: Role;
  mode?: ControlMode;
  thresholds?: Partial<SyncThresholds>;
  now?: () => number;
  send: Send;
  player: PlayerControl;
  onNotice?: (notice: SyncNotice) => void;
  clock?: ClockSync;
}

export class SyncEngine {
  role: Role;
  mode: ControlMode;
  readonly clock: ClockSync;
  readonly thresholds: SyncThresholds;
  private reference: Reference | null = null;
  private peerSnapshot: PlaybackSnapshot | null = null;
  private lastAppliedAt = -Infinity;
  private lastLocalCommandAt = -Infinity;
  private lastBroadcastAt = -Infinity;
  private lastOpenVideoAt = -Infinity;
  private lastNeedPlayerAt = -Infinity;
  private correcting = false;
  private diverged = false;
  /** 'holding' = we paused our player because the peer is watching an ad. */
  private adHold: 'none' | 'holding' | 'released' = 'none';
  private readonly now: () => number;

  constructor(private readonly options: SyncEngineOptions) {
    this.role = options.role;
    this.mode = options.mode ?? 'host';
    this.thresholds = { ...DEFAULT_SYNC_THRESHOLDS, ...options.thresholds };
    this.now = options.now ?? Date.now;
    this.clock = options.clock ?? new ClockSync();
  }

  get canControl(): boolean {
    return this.role === 'host' || this.mode === 'shared';
  }

  get isDiverged(): boolean {
    return this.diverged;
  }

  get peerPlayback(): PlaybackSnapshot | null {
    return this.peerSnapshot;
  }

  /** Our player is paused while the peer watches an ad. */
  get isHoldingForAd(): boolean {
    return this.adHold === 'holding';
  }

  private get peerInAd(): boolean {
    return this.peerSnapshot?.ad ?? false;
  }

  /** Host only: switch between host-only and shared controls. */
  setMode(mode: ControlMode): void {
    if (this.role !== 'host') return;
    this.mode = mode;
    this.options.send('CONTROL_MODE', { mode });
  }

  /** Called when the data channel opens (or re-opens). */
  onPeerReady(): void {
    if (this.role === 'host') {
      this.options.send('CONTROL_MODE', { mode: this.mode });
      this.broadcastState();
    } else {
      this.options.send('SYNC_REQUEST', {});
    }
  }

  /** Called when the local player (YouTube tab) attaches. */
  onPlayerAttached(): void {
    if (this.role === 'host' || (this.canControl && !this.reference)) {
      const snap = this.options.player.getSnapshot();
      if (snap?.videoId) {
        this.setReference(snap, 'local');
        this.options.send('VIDEO_CHANGED', { snapshot: snap });
      }
      return;
    }
    this.diverged = false;
    this.apply(true);
  }

  /** Guest: stop following a different video and jump back to the host's. */
  resync(): void {
    this.diverged = false;
    this.options.onNotice?.({ kind: 'diverged', diverged: false });
    this.apply(true);
  }

  // ---------------------------------------------------------------------------
  // Local events (already filtered of programmatic changes by the adapter)
  // ---------------------------------------------------------------------------

  handleLocalEvent(event: PlaybackEvent): void {
    const snap = event.snapshot;
    switch (event.kind) {
      case 'buffering':
      case 'state':
        return;
      case 'ad':
        this.broadcastState();
        return;
      case 'video':
        this.onLocalVideo(snap);
        return;
      case 'play':
      case 'pause':
      case 'seek':
      case 'ratechange':
        this.onLocalCommand(event.kind, snap);
        return;
    }
  }

  private onLocalVideo(snap: PlaybackSnapshot): void {
    if (this.canControl) {
      this.diverged = false;
      this.lastLocalCommandAt = this.now();
      this.setReference(snap, 'local');
      this.options.send('VIDEO_CHANGED', { snapshot: snap });
      return;
    }
    const refVideo = this.reference?.snapshot.videoId;
    if (!refVideo) return;
    if (snap.videoId === refVideo) {
      // We navigated to the host's video (e.g. after openVideo): line up.
      if (this.diverged) this.options.onNotice?.({ kind: 'diverged', diverged: false });
      this.diverged = false;
      this.apply(true);
    } else if (!this.diverged) {
      this.diverged = true;
      this.options.onNotice?.({ kind: 'diverged', diverged: true });
    }
  }

  private onLocalCommand(kind: keyof typeof COMMAND_BY_EVENT, snap: PlaybackSnapshot): void {
    if (this.diverged) return;
    // The user took over while waiting for the peer's ad: stop holding for this ad.
    if (this.adHold === 'holding' && (kind === 'play' || kind === 'pause')) this.adHold = 'released';
    if (this.canControl) {
      const reported = this.correcting && this.reference ? { ...snap, rate: this.reference.snapshot.rate } : snap;
      if (kind === 'ratechange') this.correcting = false;
      this.lastLocalCommandAt = this.now();
      this.setReference(reported, 'local');
      this.options.send(COMMAND_BY_EVENT[kind], { snapshot: reported });
      return;
    }
    // Host-only mode: revert the guest's change if it moved away from the host.
    const ref = this.reference;
    if (!ref) return;
    const expected = this.expectedTime(ref);
    const divergent =
      snap.paused !== ref.snapshot.paused ||
      Math.abs(snap.time - expected) > this.thresholds.seekAboveSec ||
      (kind === 'ratechange' && Math.abs(snap.rate - ref.snapshot.rate) > 0.01);
    if (!divergent) return;
    this.options.onNotice?.({ kind: 'control-blocked' });
    this.apply(true);
  }

  // ---------------------------------------------------------------------------
  // Remote messages
  // ---------------------------------------------------------------------------

  handleRemote(message: AnyPeerMessage): void {
    switch (message.type) {
      case 'PLAY':
      case 'PAUSE':
      case 'SEEK':
      case 'RATE':
      case 'VIDEO_CHANGED': {
        if (this.role === 'host' && this.mode === 'host') {
          // Guest is not allowed to control: answer with the authoritative state.
          this.broadcastState();
          return;
        }
        const snap = message.payload.snapshot;
        this.setPeerSnapshot(snap);
        this.setReference(snap, 'remote');
        this.diverged = false;
        this.lastLocalCommandAt = -Infinity;
        this.options.onNotice?.({ kind: 'peer-action', action: ACTION_BY_COMMAND[message.type], snapshot: snap });
        this.apply(message.type !== 'RATE');
        return;
      }
      case 'PLAYBACK_STATE': {
        const { snapshot, authoritative } = message.payload;
        this.setPeerSnapshot(snapshot);
        if (!authoritative || this.role !== 'guest') return;
        if (this.now() - this.lastLocalCommandAt < this.thresholds.settleMs) return; // our command is in flight
        if (!snapshot) {
          this.reference = null; // host closed their player
          return;
        }
        this.setReference(snapshot, 'remote');
        if (!this.options.player.isAttached() && snapshot.videoId && !snapshot.paused) this.needPlayer(snapshot);
        return;
      }
      case 'SYNC_REQUEST':
        if (this.role === 'host') this.broadcastState();
        return;
      case 'CONTROL_MODE':
        if (this.role === 'guest' && message.payload.mode !== this.mode) {
          this.mode = message.payload.mode;
          this.options.onNotice?.({ kind: 'mode-changed', mode: this.mode });
        }
        return;
      default:
        return;
    }
  }

  // ---------------------------------------------------------------------------
  // Periodic work
  // ---------------------------------------------------------------------------

  tick(): void {
    const now = this.now();
    this.updateAdHold();
    if (now - this.lastBroadcastAt >= this.thresholds.broadcastIntervalMs) this.broadcastState();
    if (this.role === 'guest') this.reconcile();
  }

  private setPeerSnapshot(snapshot: PlaybackSnapshot | null): void {
    const wasAd = this.peerInAd;
    this.peerSnapshot = snapshot;
    if (this.peerInAd !== wasAd) {
      this.options.onNotice?.({ kind: 'peer-ad', ad: this.peerInAd });
    }
  }

  /** Pauses our player while the peer watches an ad, and resumes it when the ad ends. */
  private updateAdHold(): void {
    const player = this.options.player;
    const local = player.isAttached() ? player.getSnapshot() : null;
    if (this.peerInAd) {
      if (this.adHold !== 'none' || this.diverged || !local || local.ad) return;
      const peerVideo = this.peerSnapshot?.videoId;
      if (peerVideo && local.videoId !== peerVideo) return;
      if (local.paused) return; // already paused: nothing to hold (and nothing to resume later)
      player.pause();
      this.adHold = 'holding';
      this.correcting = false;
      this.lastAppliedAt = this.now();
      // Tell the guest right away where we stopped, so they line up there after their ad.
      if (this.role === 'host') this.sendState({ ...local, paused: true, at: this.now() });
      return;
    }
    if (this.adHold === 'none') return;
    const wasHolding = this.adHold === 'holding';
    this.adHold = 'none';
    if (!wasHolding || !local || !local.paused) return;
    if (this.role === 'host') {
      player.play();
      this.lastAppliedAt = this.now();
      this.sendState({ ...local, paused: false, at: this.now() });
    } else {
      // Follow the host's position (they may have been the one watching the ad).
      this.lastAppliedAt = -Infinity;
      this.apply(true);
    }
  }

  /** Expected position (seconds) of the reference right now. */
  expectedTime(ref: Reference = this.reference!): number {
    const s = ref.snapshot;
    if (s.paused || s.buffering || s.ad) return s.time;
    const elapsed = Math.min(Math.max(0, (this.now() - ref.atLocal) / 1000), this.thresholds.maxExtrapolationSec);
    return s.time + elapsed * s.rate;
  }

  /** Current drift of the local player vs the reference, seconds (positive = ahead). */
  currentDrift(): number | null {
    const local = this.options.player.isAttached() ? this.options.player.getSnapshot() : null;
    if (!local || !this.reference || local.videoId !== this.reference.snapshot.videoId) return null;
    return local.time - this.expectedTime();
  }

  /**
   * Host view: the guest's position relative to ours, seconds (positive = guest ahead), from
   * the guest's periodic PLAYBACK_STATE. null when unknown or on different videos.
   */
  peerDrift(): number | null {
    const peer = this.peerSnapshot;
    const local = this.options.player.isAttached() ? this.options.player.getSnapshot() : null;
    if (!peer || !local || !peer.videoId || peer.videoId !== local.videoId || peer.ad || local.ad) return null;
    const ref: Reference = { snapshot: peer, atLocal: Math.min(this.clock.toLocal(peer.at), this.now()) };
    return this.expectedTime(ref) - local.time;
  }

  private reconcile(): void {
    const ref = this.reference;
    const player = this.options.player;
    if (this.diverged || !ref || !player.isAttached()) return;
    const local = player.getSnapshot();
    if (!local) {
      // Tab attached but no video on the page (e.g. a home page): offer to open the host's.
      if (ref.snapshot.videoId && !ref.snapshot.paused) this.needPlayer(ref.snapshot);
      return;
    }
    const now = this.now();
    if (now - this.lastAppliedAt < this.thresholds.settleMs) return;
    if (now - this.lastLocalCommandAt < this.thresholds.settleMs) return;
    const s = ref.snapshot;
    if (s.ad || local.ad || local.buffering) return;
    if (this.adHold === 'holding' || (this.peerInAd && this.adHold === 'none')) return;

    if (s.videoId && local.videoId !== s.videoId) {
      this.openVideo(ref);
      return;
    }
    if (s.paused !== local.paused) {
      this.apply(false);
      return;
    }
    const target = this.expectedTime(ref);
    const drift = local.time - target;
    const abs = Math.abs(drift);
    const t = this.thresholds;

    if (abs > t.seekAboveSec) {
      player.seek(target);
      if (this.correcting || Math.abs(local.rate - s.rate) > 0.001) player.setRate(s.rate);
      this.correcting = false;
      this.lastAppliedAt = now;
      return;
    }
    if (s.paused) return;
    if (!this.correcting && abs > t.ignoreBelowSec) {
      player.setRate(s.rate * (drift > 0 ? 1 - t.gentleRateDelta : 1 + t.gentleRateDelta));
      this.correcting = true;
    } else if (this.correcting && abs < Math.min(0.1, t.ignoreBelowSec / 2)) {
      player.setRate(s.rate);
      this.correcting = false;
    } else if (!this.correcting && Math.abs(local.rate - s.rate) > 0.001) {
      player.setRate(s.rate);
    }
  }

  /** Brings the local player to the reference state. */
  private apply(explicit: boolean): void {
    const ref = this.reference;
    if (!ref) return;
    const player = this.options.player;
    if (!player.isAttached()) {
      if (ref.snapshot.videoId) this.needPlayer(ref.snapshot);
      return;
    }
    const local = player.getSnapshot();
    if (!local) {
      if (ref.snapshot.videoId) this.needPlayer(ref.snapshot);
      return;
    }
    const s = ref.snapshot;
    if (s.videoId && local.videoId !== s.videoId) {
      this.openVideo(ref, explicit);
      return;
    }
    if (local.ad) return; // catch up after the ad
    if (this.peerInAd && this.adHold !== 'released') {
      // Peer is watching an ad: wait for it rather than playing on.
      if (this.adHold === 'none') this.updateAdHold();
      return;
    }
    const target = this.expectedTime(ref);
    const threshold = explicit ? this.thresholds.ignoreBelowSec : this.thresholds.seekAboveSec;
    if (Math.abs(local.time - target) > threshold) player.seek(target);
    if (s.paused !== local.paused) {
      if (s.paused) player.pause();
      else player.play();
    }
    if (Math.abs(local.rate - s.rate) > 0.001) player.setRate(s.rate);
    this.correcting = false;
    this.lastAppliedAt = this.now();
  }

  private openVideo(ref: Reference, force = false): void {
    const now = this.now();
    if (!force && now - this.lastOpenVideoAt < 8000) return;
    this.lastOpenVideoAt = now;
    this.lastAppliedAt = now;
    this.options.player.openVideo(ref.snapshot, this.expectedTime(ref));
  }

  private needPlayer(snapshot: PlaybackSnapshot): void {
    const now = this.now();
    if (now - this.lastNeedPlayerAt < 15_000) return;
    this.lastNeedPlayerAt = now;
    this.options.onNotice?.({ kind: 'need-player', snapshot });
  }

  private broadcastState(): void {
    const player = this.options.player;
    let snapshot = player.isAttached() ? player.getSnapshot() : null;
    if (snapshot && this.correcting && this.reference) snapshot = { ...snapshot, rate: this.reference.snapshot.rate };
    this.sendState(snapshot);
  }

  private sendState(snapshot: PlaybackSnapshot | null): void {
    this.lastBroadcastAt = this.now();
    this.options.send('PLAYBACK_STATE', { snapshot, authoritative: this.role === 'host' });
  }

  private setReference(snapshot: PlaybackSnapshot, source: 'local' | 'remote'): void {
    const atLocal = source === 'local' ? snapshot.at : this.clock.toLocal(snapshot.at);
    this.reference = { snapshot, atLocal: Math.min(atLocal, this.now()) };
  }
}
