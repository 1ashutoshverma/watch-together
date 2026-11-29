import { Html5VideoAdapter } from './base-adapter';

const YT_HOSTS = new Set(['www.youtube.com', 'youtube.com', 'm.youtube.com']);
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

/** Extracts the 11-char video ID from any youtube.com / youtu.be watch, shorts or embed URL. */
export function parseYouTubeVideoId(input: string | null | undefined): string | null {
  if (!input) return null;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  let id: string | null = null;
  if (url.hostname === 'youtu.be') id = url.pathname.slice(1);
  else if (YT_HOSTS.has(url.hostname)) {
    if (url.pathname === '/watch') id = url.searchParams.get('v');
    else {
      const m = /^\/(?:shorts|embed|live)\/([^/?#]+)/.exec(url.pathname);
      id = m?.[1] ?? null;
    }
  }
  return id && VIDEO_ID.test(id) ? id : null;
}

/** Canonical watch URL — the only kind of URL a peer can ask us to open. */
export function canonicalYouTubeUrl(videoId: string): string {
  if (!VIDEO_ID.test(videoId)) throw new Error('Invalid YouTube video id');
  return `https://www.youtube.com/watch?v=${videoId}`;
}

/**
 * YouTube integration. Sync runs against the YouTube tab the user is already watching
 * (signed in, with their own preferences), using the page's HTML5 <video> element.
 * Ads use the same element, so ad playback is detected and excluded from sync.
 */
export class YouTubeAdapter extends Html5VideoAdapter {
  readonly platform = 'youtube' as const;

  detect(): boolean {
    return YT_HOSTS.has(this.win.location.hostname);
  }

  protected findVideoElement(): HTMLVideoElement | null {
    const doc = this.win.document;
    return (
      doc.querySelector<HTMLVideoElement>('#movie_player video.html5-main-video') ??
      doc.querySelector<HTMLVideoElement>('video.html5-main-video') ??
      doc.querySelector<HTMLVideoElement>('#movie_player video')
    );
  }

  protected getVideoId(): string | null {
    return parseYouTubeVideoId(this.win.location.href);
  }

  getVideoUrl(): string | null {
    const id = this.getVideoId();
    return id ? canonicalYouTubeUrl(id) : null;
  }

  protected override getTitle(): string | null {
    const raw = this.win.document.title.replace(/^\(\d+\)\s*/, '').replace(/\s*-\s*YouTube$/, '');
    return raw || null;
  }

  protected override isAdPlaying(): boolean {
    const player = this.win.document.getElementById('movie_player');
    return Boolean(player && (player.classList.contains('ad-showing') || player.classList.contains('ad-interrupting')));
  }
}
