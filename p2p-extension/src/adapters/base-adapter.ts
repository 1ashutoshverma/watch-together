import type {
  PlaybackEvent,
  PlaybackEventCallback,
  PlaybackEventKind,
  PlaybackSnapshot,
  StreamingPlatformAdapter,
} from '../types/playback';

type DomKind = 'play' | 'pause' | 'seek' | 'ratechange';

/**
 * Shared logic for platforms that expose a standard HTMLVideoElement.
 *
 * It only uses the public media element API (play/pause/currentTime/playbackRate) — it never
 * touches media streams, decryption or DRM.
 *
 * Loop prevention: every programmatic change registers an "expectation". The DOM event it
 * causes consumes the expectation and is not reported, so remote commands are never echoed
 * back to the peer as if the user had done them.
 */
export abstract class Html5VideoAdapter implements StreamingPlatformAdapter {
  abstract readonly platform: PlaybackSnapshot['platform'];

  protected video: HTMLVideoElement | null = null;
  private readonly listeners = new Set<PlaybackEventCallback>();
  private readonly expectations: Array<{ kind: DomKind; until: number }> = [];
  private readonly cleanups: Array<() => void> = [];
  private seekDebounce: ReturnType<typeof setTimeout> | null = null;
  private buffering = false;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private lastVideoKey: string | null = null;
  private lastAd = false;

  constructor(
    protected readonly win: Window = window,
    protected readonly now: () => number = Date.now,
    private readonly pollMs = 1000,
  ) {}

  // ---- platform hooks -------------------------------------------------------
  abstract detect(): boolean;
  protected abstract findVideoElement(): HTMLVideoElement | null;
  abstract getVideoUrl(): string | null;
  protected abstract getVideoId(): string | null;
  protected getTitle(): string | null {
    return this.win.document.title || null;
  }
  protected isAdPlaying(): boolean {
    return false;
  }

  // ---- lifecycle ------------------------------------------------------------
  start(): void {
    this.bind();
    this.checkVideoChange();
    this.pollTimer = setInterval(() => this.poll(), this.pollMs);
  }

  destroy(): void {
    this.unbind();
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    this.listeners.clear();
  }

  subscribe(callback: PlaybackEventCallback): () => void {
    this.listeners.add(callback);
    return () => this.listeners.delete(callback);
  }

  // ---- commands ---------------------------------------------------------------
  getCurrentTime(): number {
    return this.video?.currentTime ?? 0;
  }

  async play(): Promise<void> {
    const v = this.video;
    if (!v || !v.paused) return;
    this.expect('play');
    try {
      await v.play();
    } catch {
      // Autoplay policy can block play() until the user interacts with the page.
      this.consume('play');
      throw new Error('PLAY_BLOCKED');
    }
  }

  pause(): void {
    const v = this.video;
    if (!v || v.paused) return;
    this.expect('pause');
    v.pause();
  }

  seekTo(seconds: number): void {
    const v = this.video;
    if (!v || !Number.isFinite(seconds)) return;
    const max = Number.isFinite(v.duration) ? Math.max(0, v.duration - 0.25) : seconds;
    const target = Math.min(Math.max(0, seconds), max);
    if (Math.abs(v.currentTime - target) < 0.05) return;
    this.expect('seek');
    v.currentTime = target;
  }

  setPlaybackRate(rate: number): void {
    const v = this.video;
    if (!v || !Number.isFinite(rate) || Math.abs(v.playbackRate - rate) < 0.001) return;
    this.expect('ratechange');
    v.playbackRate = rate;
  }

  getPlaybackState(): PlaybackSnapshot | null {
    const v = this.video;
    if (!v) return null;
    return {
      platform: this.platform,
      videoId: this.getVideoId(),
      url: this.getVideoUrl(),
      title: this.getTitle()?.slice(0, 300) ?? null,
      time: Number.isFinite(v.currentTime) ? v.currentTime : 0,
      duration: Number.isFinite(v.duration) ? v.duration : null,
      paused: v.paused,
      rate: v.playbackRate || 1,
      buffering: this.buffering,
      ad: this.isAdPlaying(),
      at: this.now(),
    };
  }

  // ---- internals ----------------------------------------------------------------
  protected expect(kind: DomKind, ms = 1500): void {
    this.expectations.push({ kind, until: this.now() + ms });
  }

  private consume(kind: DomKind): boolean {
    const now = this.now();
    for (let i = this.expectations.length - 1; i >= 0; i--) {
      if (this.expectations[i]!.until < now) this.expectations.splice(i, 1);
    }
    const idx = this.expectations.findIndex((e) => e.kind === kind);
    if (idx === -1) return false;
    this.expectations.splice(idx, 1);
    return true;
  }

  private emit(kind: PlaybackEventKind): void {
    const snapshot = this.getPlaybackState();
    if (!snapshot) return;
    const event: PlaybackEvent = { kind, snapshot };
    for (const l of this.listeners) l(event);
  }

  private onDom(kind: DomKind): void {
    if (this.consume(kind)) return; // programmatic: do not echo
    if (this.isAdPlaying()) return; // ad playback is not part of the shared timeline
    if (kind === 'seek') {
      // Scrubbing fires many seeks; report the final position only.
      if (this.seekDebounce) clearTimeout(this.seekDebounce);
      this.seekDebounce = setTimeout(() => this.emit('seek'), 150);
      return;
    }
    this.emit(kind);
  }

  private bind(): void {
    const v = this.findVideoElement();
    if (!v || v === this.video) return;
    this.unbind();
    this.video = v;
    const on = (type: string, fn: () => void) => {
      v.addEventListener(type, fn);
      this.cleanups.push(() => v.removeEventListener(type, fn));
    };
    on('play', () => this.onDom('play'));
    on('pause', () => this.onDom('pause'));
    on('seeked', () => this.onDom('seek'));
    on('ratechange', () => this.onDom('ratechange'));
    on('waiting', () => this.setBuffering(true));
    on('playing', () => this.setBuffering(false));
    on('canplay', () => this.setBuffering(false));
    on('loadedmetadata', () => this.checkVideoChange());
  }

  private unbind(): void {
    this.cleanups.splice(0).forEach((fn) => fn());
    this.video = null;
  }

  private setBuffering(value: boolean): void {
    if (this.buffering === value) return;
    this.buffering = value;
    this.emit('buffering');
  }

  /** Emits 'video' when the title changes, once a player element exists to report it. */
  private checkVideoChange(): void {
    const key = this.getVideoId();
    if (!key || key === this.lastVideoKey || !this.video) return;
    this.lastVideoKey = key;
    this.emit('video');
  }

  /** Handles SPA navigation, element replacement and ad transitions. */
  protected poll(): void {
    this.bind();
    this.checkVideoChange();
    const ad = this.isAdPlaying();
    if (ad !== this.lastAd) {
      this.lastAd = ad;
      this.emit('ad');
    }
  }
}
