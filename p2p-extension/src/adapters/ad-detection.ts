/**
 * Site-agnostic ad detection for HTML5 players (Hotstar, Prime Video, JioCinema, SonyLIV, ZEE5,
 * any other website). Sites mark ads differently, so this combines a few signals that only show
 * up while an ad plays:
 *
 * 1. Site-specific selectors, where a site's markup is known.
 * 2. An ad label drawn over the video ("Ad", "Ad 1 of 2", "Ad · 0:15", "Skip ad", "Sponsored").
 * 3. Ad-state class names on the player container ("ad-showing", "adBreak", "ad-playing").
 * 4. A short clip playing while a much longer video sits on the same page (separate ad element).
 *
 * Only elements over the video count, so ad labels elsewhere on the page are ignored.
 */
import type { Platform } from './sites';

const SITE_SELECTORS: Partial<Record<Platform, string>> = {
  prime: [
    '.atvwebplayersdk-ad-timer',
    '.atvwebplayersdk-ad-timer-text',
    '.atvwebplayersdk-adtimeindicator-text',
    '.atvwebplayersdk-ad-badge',
  ].join(','),
  netflix: "[data-uia='ads-info-container'],[data-uia='ad-break-indicator']",
};

/** Short overlay texts that only appear during an ad. */
const AD_TEXT = [
  /^(ad|ads|advertisement|sponsored)\s*$/i,
  /^(ad|ads|advertisement)\s*[·•:|(-]/i,
  /^(ad|ads)\s+\d/i,
  /\bad\s+\d+\s+(of|\/)\s+\d+\b/i,
  /\bskip\s+ads?\b/i,
  /\bads?\s+(ends?|will end)\s+in\b/i,
  /\b(video|content|show|programme|program)\s+will\s+(resume|play|start)\s+(after|in)\b/i,
  /^(advertisement|ad)\s+break\b/i,
];

const AD_WORDS = new Set(['ad', 'ads', 'advert', 'advertisement']);
const AD_STATE_WORDS = new Set(['showing', 'playing', 'break', 'pod', 'active', 'running', 'mode', 'interrupting']);
const AD_UI_WORDS = new Set(['timer', 'countdown', 'badge', 'label', 'overlay', 'indicator', 'skip', 'progress', 'info']);

/** Splits `ad-showing`, `adBreak`, `AdBadge`, `ad_timer` into lowercase words. */
function words(token: string): string[] {
  return token
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .split(/[\s_-]+/)
    .map((w) => w.toLowerCase())
    .filter(Boolean);
}

function classWords(el: Element): string[][] {
  const tokens = [...el.classList];
  const id = el.id;
  if (id) tokens.push(id);
  const testId = el.getAttribute('data-testid') ?? el.getAttribute('data-test-id') ?? el.getAttribute('data-uia');
  if (testId) tokens.push(testId);
  return tokens.map(words);
}

/** `ad` + a state word in one token, e.g. "ad-showing", "adBreak", "ads-playing". */
function hasAdStateClass(el: Element): boolean {
  return classWords(el).some((w) => w.some((x) => AD_WORDS.has(x)) && w.some((x) => AD_STATE_WORDS.has(x)));
}

/** `ad` + a UI word in one token, e.g. "ad-timer", "AdBadge", "skip-ad". */
function hasAdUiClass(el: Element): boolean {
  return classWords(el).some((w) => w.some((x) => AD_WORDS.has(x)) && w.some((x) => AD_UI_WORDS.has(x) || AD_STATE_WORDS.has(x)));
}

function overlaps(el: Element, area: DOMRect): boolean {
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0) return false;
  return r.left < area.right && r.right > area.left && r.top < area.bottom && r.bottom > area.top;
}

function isShown(el: Element): boolean {
  const view = el.ownerDocument.defaultView;
  const style = view?.getComputedStyle(el);
  return !style || (style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || 1) > 0);
}

/** The element that wraps the player UI (controls and overlays usually live here). */
function playerContainer(video: HTMLVideoElement, levels = 5): Element {
  let el: Element = video;
  for (let i = 0; i < levels && el.parentElement && el.parentElement !== el.ownerDocument.body; i++) el = el.parentElement;
  return el;
}

function ownText(el: Element): string {
  return (el.textContent ?? '').replace(/\s+/g, ' ').trim();
}

export function detectAd(doc: Document, video: HTMLVideoElement | null, platform?: Platform): boolean {
  if (!video) return false;
  const rect = video.getBoundingClientRect();
  // jsdom and hidden players report 0×0; fall back to the viewport.
  const area =
    rect.width > 0 && rect.height > 0
      ? rect
      : ({ left: 0, top: 0, right: Infinity, bottom: Infinity } as DOMRect);

  const site = platform ? SITE_SELECTORS[platform] : undefined;
  if (site) {
    for (const el of doc.querySelectorAll(site)) if (isShown(el) && (ownText(el) || overlaps(el, area))) return true;
  }

  // 3. Ad-state classes on the video or its containers.
  for (let el: Element | null = video; el && el !== doc.body; el = el.parentElement) {
    if (hasAdStateClass(el)) return true;
  }

  // 2. Ad labels / ad UI drawn over the video.
  const container = playerContainer(video);
  const candidates = container.querySelectorAll('div, span, p, button, a, label');
  let checked = 0;
  for (const el of candidates) {
    if (++checked > 1500) break;
    const text = ownText(el);
    const labelled = text.length > 0 && text.length <= 40 && el.children.length <= 2 && AD_TEXT.some((re) => re.test(text));
    const aria = el.getAttribute('aria-label');
    const ariaAd = aria ? AD_TEXT.some((re) => re.test(aria.trim())) : false;
    // An empty "ad-overlay" div can sit over the player all the time: class-only matches need text.
    if (!labelled && !ariaAd && !(text.length > 0 && text.length <= 40 && hasAdUiClass(el))) continue;
    if (isShown(el) && overlaps(el, area)) return true;
  }

  // 4. A short clip playing while a much longer video is on the page (ad in its own element).
  const videos = [...doc.querySelectorAll('video')];
  if (videos.length > 1) {
    const len = (v: HTMLVideoElement) => (Number.isFinite(v.duration) ? v.duration : 0);
    const shortPlaying = videos.some((v) => !v.paused && len(v) > 0 && len(v) <= 180 && overlaps(v, area));
    const longOne = videos.some((v) => len(v) >= 600);
    if (shortPlaying && longOne) return true;
  }
  return false;
}
