/**
 * Supported streaming sites. Each participant watches on their own account; the extension only
 * drives the page's standard media element (or, for Netflix, the site's own player API) — it never
 * touches media data or DRM.
 */

/** `web` = any other website the user enabled with "Use current tab" (per-site permission). */
export type Platform = 'youtube' | 'netflix' | 'hotstar' | 'prime' | 'jiocinema' | 'sonyliv' | 'zee5' | 'web';

export interface SiteInfo {
  platform: Platform;
  name: string;
  /** Hostnames this site is served from. */
  hosts: RegExp;
  /** Optional extra check (e.g. Prime Video on amazon.* lives under /gp/video). */
  accepts?: (url: URL) => boolean;
  /** Content-script match patterns (manifest). */
  matches: string[];
}

export const SITES: SiteInfo[] = [
  {
    platform: 'youtube',
    name: 'YouTube',
    hosts: /^(www\.|m\.)?youtube\.com$/,
    matches: ['https://www.youtube.com/*'],
  },
  {
    platform: 'netflix',
    name: 'Netflix',
    hosts: /^www\.netflix\.com$/,
    matches: ['https://www.netflix.com/*'],
  },
  {
    platform: 'hotstar',
    name: 'Hotstar',
    hosts: /^(www\.)?(hotstar|jiohotstar)\.com$/,
    matches: ['https://www.hotstar.com/*', 'https://www.jiohotstar.com/*'],
  },
  {
    platform: 'prime',
    name: 'Prime Video',
    hosts: /^(www\.primevideo\.com|www\.amazon\.(com|in|co\.uk|de))$/,
    accepts: (url) => url.hostname === 'www.primevideo.com' || url.pathname.startsWith('/gp/video/'),
    matches: [
      'https://www.primevideo.com/*',
      'https://www.amazon.com/gp/video/*',
      'https://www.amazon.in/gp/video/*',
      'https://www.amazon.co.uk/gp/video/*',
      'https://www.amazon.de/gp/video/*',
    ],
  },
  {
    platform: 'jiocinema',
    name: 'JioCinema',
    hosts: /^www\.jiocinema\.com$/,
    matches: ['https://www.jiocinema.com/*'],
  },
  {
    platform: 'sonyliv',
    name: 'SonyLIV',
    hosts: /^www\.sonyliv\.com$/,
    matches: ['https://www.sonyliv.com/*'],
  },
  {
    platform: 'zee5',
    name: 'ZEE5',
    hosts: /^www\.zee5\.com$/,
    matches: ['https://www.zee5.com/*'],
  },
];

export const STREAMING_MATCHES = SITES.filter((s) => s.platform !== 'youtube').flatMap((s) => s.matches);

/** A built-in site (content scripts declared in the manifest). */
export function siteForUrl(input: string | null | undefined): SiteInfo | null {
  if (!input) return null;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  return SITES.find((s) => s.hosts.test(url.hostname) && (!s.accepts || s.accepts(url))) ?? null;
}

/** Any http(s) page that is not a built-in site, as a per-host "web" site. */
export function genericSiteForUrl(input: string | null | undefined): SiteInfo | null {
  if (!input || siteForUrl(input)) return null;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const host = url.hostname.replace(/^www\./, '');
  const escaped = url.hostname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return { platform: 'web', name: host, hosts: new RegExp(`^${escaped}$`), matches: [`${url.origin}/*`] };
}

/** Built-in site first, otherwise a generic per-host site. */
export function anySiteForUrl(input: string | null | undefined): SiteInfo | null {
  return siteForUrl(input) ?? genericSiteForUrl(input);
}

/** Human name for a snapshot's site: "Hotstar", or the hostname for generic sites. */
export function platformName(platform: Platform | string | null | undefined, url?: string | null): string {
  if (platform === 'web') return genericSiteForUrl(url)?.name ?? 'a website';
  return SITES.find((s) => s.platform === platform)?.name ?? 'the video site';
}

/** Two URLs are on "the same site" (built-in platform, or same host for generic sites). */
export function sameSite(a: string | null | undefined, b: string | null | undefined): boolean {
  const sa = anySiteForUrl(a);
  const sb = anySiteForUrl(b);
  if (!sa || !sb || sa.platform !== sb.platform) return false;
  return sa.platform !== 'web' || new URL(a!).host === new URL(b!).host;
}

/**
 * Stable identifier for "the same title" on a site, used to tell whether both people are
 * watching the same thing. Falls back to the path.
 */
export function contentKey(input: string): string | null {
  const site = anySiteForUrl(input);
  if (!site) return null;
  const url = new URL(input);
  if (site.platform === 'web') return `web:${url.host}${url.pathname}${url.search}`.slice(0, 200);
  const path = url.pathname.replace(/\/+$/, '');
  let id: string | undefined;
  switch (site.platform) {
    case 'netflix':
      id = /^\/watch\/(\d+)/.exec(path)?.[1];
      break;
    case 'hotstar':
      // …/<show>/<showId>/<episode-slug>/<contentId>/watch
      id = /\/(\d{6,})\/watch$/.exec(path)?.[1] ?? /\/(\d{6,})$/.exec(path)?.[1];
      break;
    case 'prime':
      id = /\/detail\/([A-Za-z0-9]+)/.exec(path)?.[1] ?? url.searchParams.get('gti') ?? undefined;
      break;
    default:
      id = path.split('/').filter(Boolean).pop();
  }
  const key = `${site.platform}:${id ?? path}`;
  return key.slice(0, 200);
}

/**
 * The URL we let a peer open for us: same supported site, no query string or fragment
 * (they can carry session tokens or tracking). YouTube keeps only `v`.
 */
export function shareableUrl(input: string | null | undefined): string | null {
  const site = anySiteForUrl(input);
  if (!site || !input) return null;
  const url = new URL(input);
  // Generic sites often identify the video in the query string, so keep it (fragment dropped).
  if (site.platform === 'web') return `${url.origin}${url.pathname}${url.search}`.slice(0, 2000);
  if (site.platform === 'youtube') {
    const v = url.searchParams.get('v');
    return v && /^[A-Za-z0-9_-]{11}$/.test(v) ? `https://www.youtube.com/watch?v=${v}` : null;
  }
  if (site.platform === 'prime' && url.searchParams.get('gti')) {
    return `${url.origin}${url.pathname}?gti=${encodeURIComponent(url.searchParams.get('gti')!)}`;
  }
  return `${url.origin}${url.pathname}`;
}
