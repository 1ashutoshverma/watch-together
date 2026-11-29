import type { IceServer } from '../../shared/signaling';
import type { Env } from './env';

/**
 * Fetches short-lived TURN credentials from Cloudflare Realtime TURN.
 * Returns [] when TURN is not configured, so the extension falls back to STUN only.
 * The long-lived API token stays in the Worker as a secret; clients only ever receive
 * credentials that expire after TURN_CREDENTIAL_TTL_SECONDS.
 */
export async function fetchTurnIceServers(env: Env, fetchImpl: typeof fetch = fetch): Promise<IceServer[]> {
  if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return staticTurnServers(env);
  const ttl = clampInt(env.TURN_CREDENTIAL_TTL_SECONDS, 3600, 300, 86_400);
  const res = await fetchImpl(
    `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ttl }),
    },
  );
  if (!res.ok) throw new Error(`TURN credential request failed (${res.status})`);
  return normalizeIceServers(await res.json());
}

/** Accepts both `{ iceServers: [...] }` and the older `{ iceServers: {...} }` response shapes. */
export function normalizeIceServers(body: unknown): IceServer[] {
  const raw = (body as { iceServers?: unknown })?.iceServers;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const out: IceServer[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const { urls, username, credential } = entry as Record<string, unknown>;
    const urlList = (Array.isArray(urls) ? urls : [urls]).filter((u): u is string => typeof u === 'string');
    // Browsers block port 53; Cloudflare recommends filtering those URLs out.
    const usable = urlList.filter((u) => !/:53(\?|$)/.test(u));
    if (usable.length === 0) continue;
    out.push({
      urls: usable,
      ...(typeof username === 'string' ? { username } : {}),
      ...(typeof credential === 'string' ? { credential } : {}),
    });
  }
  return out;
}

export function clampInt(value: string | undefined, fallback: number, min: number, max: number): number {
  const n = Number.parseInt(value ?? '', 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/** Fixed-credential TURN provider (TURN_URLS + TURN_USERNAME + TURN_CREDENTIAL). */
export function staticTurnServers(env: Env): IceServer[] {
  const urls = (env.TURN_URLS ?? '')
    .split(',')
    .map((u) => u.trim())
    .filter((u) => /^turns?:[^\s]{1,250}$/.test(u));
  if (!urls.length || !env.TURN_USERNAME || !env.TURN_CREDENTIAL) return [];
  return [{ urls, username: env.TURN_USERNAME, credential: env.TURN_CREDENTIAL }];
}
