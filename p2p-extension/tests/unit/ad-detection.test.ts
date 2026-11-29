// @vitest-environment jsdom
import { beforeAll, describe, expect, it } from 'vitest';
import { detectAd } from '../../src/adapters/ad-detection';

function player(html: string): HTMLVideoElement {
  document.body.innerHTML = `<div class="player"><div class="wrap"><video></video></div>${html}</div>`;
  return document.querySelector('video')!;
}

function fakeVideo(v: HTMLVideoElement, duration: number, paused: boolean) {
  Object.defineProperty(v, 'duration', { get: () => duration, configurable: true });
  Object.defineProperty(v, 'paused', { get: () => paused, configurable: true });
}

describe('detectAd (any site)', () => {
  beforeAll(() => {
    // jsdom has no layout: give every element the same on-screen box as the video.
    Element.prototype.getBoundingClientRect = () =>
      ({ left: 0, top: 0, right: 640, bottom: 360, width: 640, height: 360, x: 0, y: 0, toJSON() {} }) as DOMRect;
  });

  it('ignores a normal player', () => {
    const v = player('<div class="controls"><span>12:04</span><button>Skip intro</button><div class="ad-container"></div></div>');
    expect(detectAd(document, v, 'hotstar')).toBe(false);
  });

  it('detects an ad label over the player', () => {
    for (const label of ['Ad', 'Ad · 0:15', 'Ad 1 of 2', 'Skip Ad', 'Sponsored', 'Your video will resume after the ad']) {
      const v = player(`<div class="overlay"><span>${label}</span></div>`);
      expect(detectAd(document, v, 'hotstar'), label).toBe(true);
    }
  });

  it('detects ad-state classes on the player', () => {
    const v = player('');
    document.querySelector('.wrap')!.classList.add('adBreak');
    expect(detectAd(document, v, 'web')).toBe(true);
  });

  it('does not treat words that merely contain "ad" as ads', () => {
    const v = player('<div class="loading-overlay"><span>Loading</span></div><div class="header-download"><span>Download</span></div>');
    document.querySelector('.wrap')!.classList.add('player-loaded', 'download-showing');
    expect(detectAd(document, v, 'web')).toBe(false);
  });

  it('detects Prime Video ad timer', () => {
    const v = player('<div class="atvwebplayersdk-ad-timer"><span>Ad 0:20</span></div>');
    expect(detectAd(document, v, 'prime')).toBe(true);
  });

  it('detects a short clip playing in a separate element next to the title', () => {
    document.body.innerHTML = '<div><video id="main"></video><video id="ad"></video></div>';
    const main = document.getElementById('main') as HTMLVideoElement;
    const ad = document.getElementById('ad') as HTMLVideoElement;
    fakeVideo(main, 2400, true);
    fakeVideo(ad, 20, false);
    expect(detectAd(document, main, 'jiocinema')).toBe(true);
    fakeVideo(ad, 20, true);
    expect(detectAd(document, main, 'jiocinema')).toBe(false);
  });
});
