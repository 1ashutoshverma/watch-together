import { Html5VideoAdapter } from './base-adapter';
import { detectAd } from './ad-detection';
import { anySiteForUrl, contentKey, shareableUrl, type Platform, type SiteInfo } from './sites';

export const NETFLIX_BRIDGE_TAG = '__watchPartyNetflix';

/** Picks the main video on pages that may contain several (previews, trailers, ad slots). */
export function bestVideo(doc: Document): HTMLVideoElement | null {
  const videos = [...doc.querySelectorAll('video')].filter((v) => v.readyState > 0 || v.currentSrc);
  if (!videos.length) return null;
  return videos.sort(
    (a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight || (b.duration || 0) - (a.duration || 0),
  )[0]!;
}

const TITLE_SUFFIX = /\s*[-|]\s*(Disney\+ ?Hotstar|JioHotstar|Hotstar|JioCinema|Netflix|Prime Video|Amazon\.\S+|SonyLIV|ZEE5).*$/i;

/**
 * Netflix, Hotstar, Prime Video, JioCinema, SonyLIV, ZEE5, and any other site with an HTML5 video. Each person plays the title on their
 * own account; we only call play/pause/seek on the page's player.
 */
export class StreamingSiteAdapter extends Html5VideoAdapter {
  readonly platform: Platform;

  constructor(
    private readonly site: SiteInfo,
    win: Window = window,
  ) {
    super(win);
    this.platform = site.platform;
  }

  detect(): boolean {
    return anySiteForUrl(this.win.location.href)?.platform === this.platform;
  }

  protected findVideoElement(): HTMLVideoElement | null {
    return bestVideo(this.win.document);
  }

  protected getVideoId(): string | null {
    return contentKey(this.win.location.href);
  }

  getVideoUrl(): string | null {
    return shareableUrl(this.win.location.href);
  }

  protected override getTitle(): string | null {
    const doc = this.win.document;
    const pick = (selector: string) => doc.querySelector(selector)?.textContent?.trim().replace(/\s+/g, ' ') || null;
    if (this.platform === 'netflix') return pick("[data-uia='video-title']") ?? doc.title;
    if (this.platform === 'prime') return pick('.atvwebplayersdk-title-text') ?? doc.title.replace(TITLE_SUFFIX, '');
    return doc.title.replace(TITLE_SUFFIX, '').trim() || doc.title || null;
  }

  private adCache: { at: number; value: boolean } | null = null;

  /** Ads on any site: see ad-detection.ts. Cached briefly since it scans the player's DOM. */
  protected override isAdPlaying(): boolean {
    const now = Date.now();
    if (this.adCache && now - this.adCache.at < 250) return this.adCache.value;
    const value = detectAd(this.win.document, this.video, this.platform);
    this.adCache = { at: now, value };
    return value;
  }

  // Netflix rejects direct currentTime changes (playback error M7375); use its own player API,
  // which lives in the page's JS world (see netflix-player.content.ts).
  override async play(): Promise<void> {
    if (this.platform !== 'netflix') return super.play();
    if (!this.video || !this.video.paused) return;
    this.expect('play');
    this.netflix('play');
  }

  override pause(): void {
    if (this.platform !== 'netflix') return super.pause();
    if (!this.video || this.video.paused) return;
    this.expect('pause');
    this.netflix('pause');
  }

  override seekTo(seconds: number): void {
    if (this.platform !== 'netflix') return super.seekTo(seconds);
    if (!this.video || !Number.isFinite(seconds)) return;
    if (Math.abs(this.video.currentTime - seconds) < 0.05) return;
    this.expect('seek');
    this.netflix('seek', Math.max(0, Math.round(seconds * 1000)));
  }

  private netflix(cmd: 'play' | 'pause' | 'seek', value?: number): void {
    this.win.postMessage({ [NETFLIX_BRIDGE_TAG]: true, cmd, value }, this.win.location.origin);
  }
}
