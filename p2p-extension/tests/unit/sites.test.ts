// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://www.netflix.com/watch/81234567"}
import { describe, expect, it, vi } from 'vitest';
import { contentKey, genericSiteForUrl, platformName, sameSite, shareableUrl, siteForUrl, STREAMING_MATCHES } from '../../src/adapters/sites';
import { NETFLIX_BRIDGE_TAG, StreamingSiteAdapter, bestVideo } from '../../src/adapters/streaming-adapter';

const HOTSTAR =
  'https://www.hotstar.com/in/shows/game-of-thrones/1971002880/what-is-dead-may-never-die/1971034971/watch';

describe('streaming site detection', () => {
  it('recognises supported sites and rejects others', () => {
    expect(siteForUrl(HOTSTAR)?.platform).toBe('hotstar');
    expect(siteForUrl('https://www.jiohotstar.com/in/movies/x/123456789/watch')?.platform).toBe('hotstar');
    expect(siteForUrl('https://www.netflix.com/watch/81234567')?.platform).toBe('netflix');
    expect(siteForUrl('https://www.primevideo.com/detail/0ABCDEF/')?.platform).toBe('prime');
    expect(siteForUrl('https://www.amazon.in/gp/video/detail/B0XYZ')?.platform).toBe('prime');
    expect(siteForUrl('https://www.amazon.in/dp/B0SHOES')).toBeNull(); // not Prime Video
    expect(siteForUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ')?.platform).toBe('youtube');
    expect(siteForUrl('http://www.netflix.com/watch/1')).toBeNull(); // https only
    expect(siteForUrl('https://netflix.com.evil.example/watch/1')).toBeNull();
    expect(siteForUrl('not a url')).toBeNull();
    expect(platformName('hotstar')).toBe('Hotstar');
  });

  it('derives the same content key for the same title', () => {
    expect(contentKey(HOTSTAR)).toBe('hotstar:1971034971');
    expect(contentKey(`${HOTSTAR}?utm=whatever`)).toBe('hotstar:1971034971');
    expect(contentKey('https://www.netflix.com/watch/81234567?trackId=1')).toBe('netflix:81234567');
    expect(contentKey('https://www.primevideo.com/detail/0ABCDEF/ref=atv')).toBe('prime:0ABCDEF');
    expect(contentKey('https://www.jiocinema.com/movies/some-movie/3912345')).toBe('jiocinema:3912345');
  });

  it('only shares sanitized URLs (no query strings or fragments)', () => {
    expect(shareableUrl(`${HOTSTAR}?token=secret#x`)).toBe(HOTSTAR);
    expect(shareableUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=abc')).toBe(
      'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    );
    expect(shareableUrl('javascript:alert(1)')).toBeNull();
    expect(shareableUrl('chrome://settings')).toBeNull();
  });

  it('treats any other http(s) site as a per-host generic site', () => {
    const site = genericSiteForUrl('https://www.example-stream.tv/watch?id=42#t=10');
    expect(site).toMatchObject({ platform: 'web', name: 'example-stream.tv', matches: ['https://www.example-stream.tv/*'] });
    expect(genericSiteForUrl(HOTSTAR)).toBeNull(); // built-in sites are not generic
    expect(genericSiteForUrl('file:///etc/passwd')).toBeNull();
    expect(contentKey('https://www.example-stream.tv/watch?id=42#t=10')).toBe('web:www.example-stream.tv/watch?id=42');
    expect(shareableUrl('https://www.example-stream.tv/watch?id=42#t=10')).toBe('https://www.example-stream.tv/watch?id=42');
    expect(platformName('web', 'https://www.example-stream.tv/x')).toBe('example-stream.tv');
    expect(sameSite('https://a.example/1', 'https://a.example/2')).toBe(true);
    expect(sameSite('https://a.example/1', 'https://b.example/1')).toBe(false);
    expect(sameSite(HOTSTAR, 'https://www.hotstar.com/in/movies/x/123456789/watch')).toBe(true);
  });

  it('builds content-script match patterns for every non-YouTube site', () => {
    expect(STREAMING_MATCHES).toContain('https://www.netflix.com/*');
    expect(STREAMING_MATCHES).toContain('https://www.hotstar.com/*');
    expect(STREAMING_MATCHES).toContain('https://www.amazon.in/gp/video/*');
    expect(STREAMING_MATCHES.some((m) => m.includes('youtube'))).toBe(false);
  });
});

describe('StreamingSiteAdapter', () => {
  function addVideo(width: number, ready = true) {
    const v = document.createElement('video');
    Object.defineProperty(v, 'clientWidth', { value: width });
    Object.defineProperty(v, 'clientHeight', { value: width / 2 });
    Object.defineProperty(v, 'readyState', { value: ready ? 4 : 0 });
    let paused = false;
    Object.defineProperty(v, 'paused', { get: () => paused });
    v.pause = () => {
      paused = true;
    };
    document.body.appendChild(v);
    return v;
  }

  it('picks the largest playable video (not previews)', () => {
    document.body.innerHTML = '';
    addVideo(200);
    const main = addVideo(1280);
    addVideo(1920, false); // not loaded
    expect(bestVideo(document)).toBe(main);
  });

  it('routes Netflix commands through the page-world player bridge', () => {
    document.body.innerHTML = '';
    addVideo(1280);
    const post = vi.spyOn(window, 'postMessage');
    const adapter = new StreamingSiteAdapter(siteForUrl(window.location.href)!, window);
    adapter.start();
    adapter.seekTo(42.5);
    adapter.pause();
    expect(post).toHaveBeenCalledWith({ [NETFLIX_BRIDGE_TAG]: true, cmd: 'seek', value: 42500 }, 'https://www.netflix.com');
    expect(post).toHaveBeenCalledWith({ [NETFLIX_BRIDGE_TAG]: true, cmd: 'pause', value: undefined }, 'https://www.netflix.com');
    expect(adapter.getPlaybackState()?.videoId).toBe('netflix:81234567');
    adapter.destroy();
  });
});
