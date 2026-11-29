// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://www.youtube.com/watch?v=dQw4w9WgXcQ"}
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { YouTubeAdapter, canonicalYouTubeUrl, parseYouTubeVideoId } from '../../src/adapters/youtube-adapter';
import type { PlaybackEvent } from '../../src/types/playback';

describe('YouTube URL helpers', () => {
  it('extracts video ids from all common URL shapes', () => {
    expect(parseYouTubeVideoId('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10s')).toBe('dQw4w9WgXcQ');
    expect(parseYouTubeVideoId('https://youtu.be/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(parseYouTubeVideoId('https://www.youtube.com/shorts/dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(parseYouTubeVideoId('https://m.youtube.com/watch?v=dQw4w9WgXcQ')).toBe('dQw4w9WgXcQ');
    expect(parseYouTubeVideoId('https://evil.example/watch?v=dQw4w9WgXcQ')).toBeNull();
    expect(parseYouTubeVideoId('https://www.youtube.com/watch?v=<script>')).toBeNull();
    expect(parseYouTubeVideoId('javascript:alert(1)')).toBeNull();
  });

  it('builds canonical URLs only from valid ids', () => {
    expect(canonicalYouTubeUrl('dQw4w9WgXcQ')).toBe('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
    expect(() => canonicalYouTubeUrl('../../x')).toThrow();
  });
});

/** Minimal fake <video> that behaves like HTMLMediaElement for our adapter. */
function makeVideo() {
  const v = document.createElement('video');
  let paused = true;
  let time = 0;
  let rate = 1;
  Object.defineProperty(v, 'paused', { get: () => paused });
  Object.defineProperty(v, 'duration', { get: () => 600 });
  Object.defineProperty(v, 'currentTime', {
    get: () => time,
    set: (t: number) => {
      time = t;
      queueMicrotask(() => v.dispatchEvent(new Event('seeked')));
    },
  });
  Object.defineProperty(v, 'playbackRate', {
    get: () => rate,
    set: (r: number) => {
      rate = r;
      v.dispatchEvent(new Event('ratechange'));
    },
  });
  v.play = vi.fn(async () => {
    paused = false;
    v.dispatchEvent(new Event('play'));
  });
  v.pause = vi.fn(() => {
    paused = true;
    v.dispatchEvent(new Event('pause'));
  });
  return {
    v,
    /** Simulate the user clicking the YouTube controls. */
    userPlay() {
      paused = false;
      v.dispatchEvent(new Event('play'));
    },
    userSeek(t: number) {
      time = t;
      v.dispatchEvent(new Event('seeked'));
    },
  };
}

describe('YouTubeAdapter', () => {
  let adapter: YouTubeAdapter;
  let fake: ReturnType<typeof makeVideo>;
  let events: PlaybackEvent[];

  beforeEach(() => {
    vi.useFakeTimers();
    window.history.replaceState({}, '', '/watch?v=dQw4w9WgXcQ');
    document.title = 'Never Gonna Give You Up - YouTube';
    document.body.innerHTML = '<div id="movie_player"></div>';
    fake = makeVideo();
    fake.v.classList.add('html5-main-video');
    document.getElementById('movie_player')!.appendChild(fake.v);
    adapter = new YouTubeAdapter(window);
    adapter.start();
    events = [];
    adapter.subscribe((e) => events.push(e));
  });

  afterEach(() => {
    adapter.destroy();
    vi.useRealTimers();
  });

  it('reports user actions', async () => {
    fake.userPlay();
    fake.userSeek(42);
    await vi.advanceTimersByTimeAsync(200);
    expect(events.map((e) => e.kind)).toEqual(['play', 'seek']);
    expect(events[1]!.snapshot.time).toBe(42);
    expect(events[0]!.snapshot.title).toBe('Never Gonna Give You Up');
    expect(events[0]!.snapshot.videoId).toBe('dQw4w9WgXcQ');
  });

  it('does not echo programmatic play/pause/seek/rate (loop prevention)', async () => {
    await adapter.play();
    adapter.seekTo(100);
    adapter.setPlaybackRate(1.05);
    adapter.pause();
    await vi.advanceTimersByTimeAsync(300);
    expect(events.filter((e) => ['play', 'pause', 'seek', 'ratechange'].includes(e.kind))).toEqual([]);
    // ...but a later user action is still reported.
    fake.userSeek(5);
    await vi.advanceTimersByTimeAsync(200);
    expect(events.map((e) => e.kind)).toEqual(['seek']);
  });

  it('debounces scrubbing into one seek', async () => {
    for (let t = 1; t <= 10; t++) fake.userSeek(t * 10);
    await vi.advanceTimersByTimeAsync(200);
    expect(events.filter((e) => e.kind === 'seek')).toHaveLength(1);
    expect(events[0]!.snapshot.time).toBe(100);
  });

  it('detects ads and suppresses ad playback events', async () => {
    document.getElementById('movie_player')!.classList.add('ad-showing');
    await vi.advanceTimersByTimeAsync(1100);
    expect(events.at(-1)).toMatchObject({ kind: 'ad', snapshot: { ad: true } });
    fake.userPlay();
    expect(events.filter((e) => e.kind === 'play')).toHaveLength(0);
  });

  it('reports the title position (not the ad clock) during an ad, and hides the switch back', async () => {
    fake.userSeek(300);
    await vi.advanceTimersByTimeAsync(1100); // poll records the content position
    events = [];
    const player = document.getElementById('movie_player')!;
    player.classList.add('ad-showing');
    fake.userSeek(0); // the ad loads into the same <video> at 0:00
    await vi.advanceTimersByTimeAsync(1100);
    expect(adapter.getPlaybackState()).toMatchObject({ ad: true, time: 300 });
    player.classList.remove('ad-showing');
    // YouTube restores the title: these must not be reported as the user seeking/playing.
    fake.userSeek(0);
    fake.userSeek(300);
    fake.userPlay();
    await vi.advanceTimersByTimeAsync(500);
    expect(events.filter((e) => e.kind === 'seek' || e.kind === 'play')).toEqual([]);
    expect(adapter.getPlaybackState()?.ad).toBe(true); // still settling
    await vi.advanceTimersByTimeAsync(3000);
    expect(adapter.getPlaybackState()).toMatchObject({ ad: false, time: 300 });
    expect(events.at(-1)).toMatchObject({ kind: 'ad', snapshot: { ad: false } });
  });

  it('detects SPA navigation to another video', async () => {
    window.history.pushState({}, '', '/watch?v=aaaaaaaaaaa');
    await vi.advanceTimersByTimeAsync(1100);
    expect(events.at(-1)).toMatchObject({ kind: 'video', snapshot: { videoId: 'aaaaaaaaaaa' } });
  });

  it('clamps seeks to the video duration', () => {
    adapter.seekTo(10_000);
    expect(adapter.getCurrentTime()).toBeLessThanOrEqual(600);
    adapter.seekTo(-5);
    expect(adapter.getCurrentTime()).toBe(0);
  });
});
