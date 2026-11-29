import type { Env } from './env';

/** Origins allowed to open signaling WebSockets. */
export function allowedOrigins(env: Env): { any: boolean; list: Set<string> } {
  const list = new Set(
    (env.ALLOWED_ORIGINS ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  if (env.EXTENSION_ID && /^[a-p]{32}$/.test(env.EXTENSION_ID)) list.add(`chrome-extension://${env.EXTENSION_ID}`);
  const any = list.has('*');
  list.delete('*');
  return { any, list };
}

export function isOriginAllowed(origin: string | null, env: Env): boolean {
  const { any, list } = allowedOrigins(env);
  if (any) return true;
  if (!origin) return false;
  return list.has(origin);
}

/**
 * Fixed-window rate limiter. Prefers the Workers Rate Limiting binding (shared across
 * Cloudflare's edge, no storage involved); falls back to a per-isolate in-memory window
 * for local development.
 */
export class RateLimiter {
  private readonly windows = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly limit: number,
    private readonly periodMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  async check(key: string, binding?: RateLimit): Promise<boolean> {
    if (binding) {
      try {
        const { success } = await binding.limit({ key });
        return success;
      } catch {
        // Fall through to the local limiter if the binding misbehaves.
      }
    }
    const now = this.now();
    if (this.windows.size > 10_000) this.prune(now);
    const entry = this.windows.get(key);
    if (!entry || entry.resetAt <= now) {
      this.windows.set(key, { count: 1, resetAt: now + this.periodMs });
      return true;
    }
    entry.count++;
    return entry.count <= this.limit;
  }

  private prune(now: number): void {
    for (const [k, v] of this.windows) if (v.resetAt <= now) this.windows.delete(k);
  }
}

export function clientKey(request: Request): string {
  return request.headers.get('CF-Connecting-IP') ?? 'local';
}

export const SECURITY_HEADERS: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
};

export function withHeaders(response: Response, headers: Record<string, string>): Response {
  const out = new Response(response.body, response);
  for (const [k, v] of Object.entries(headers)) out.headers.set(k, v);
  return out;
}

export function json(data: unknown, status = 200, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extra },
  });
}
