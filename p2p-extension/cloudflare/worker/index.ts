/**
 * Watch Party signaling Worker.
 *
 *   GET  /ws/new                    WebSocket: create a room (room ID minted here, server-side)
 *   GET  /ws/room/:roomId           WebSocket: join / re-join an existing room
 *   POST /api/rooms/:roomId/invite  Landing page: check an invitation without joining
 *   GET  /join/:roomId              Invitation landing page (token is in the URL fragment)
 *   GET  /config.js                 Landing page runtime config (extension ID, store URL)
 *   GET  /healthz
 *
 * The Worker never sees media or chat. It does not persist anything.
 */
import { generateRoomId, isRoomId } from '../../shared/ids';
import { INTERNAL_HEADERS, WatchPartyRoom } from '../durable-objects/room';
import type { Env } from './env';
import { RateLimiter, SECURITY_HEADERS, clientKey, isOriginAllowed, json, withHeaders } from './security';

export { WatchPartyRoom };

const createLimiter = new RateLimiter(10, 60_000);
const joinLimiter = new RateLimiter(60, 60_000);

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      if (path === '/healthz') return json({ ok: true });

      if (path === '/ws/new') {
        return await handleSocket(request, env, generateRoomId(), 'create');
      }

      const wsMatch = /^\/ws\/room\/([^/]+)$/.exec(path);
      if (wsMatch) {
        const roomId = wsMatch[1]!;
        if (!isRoomId(roomId)) return json({ error: 'ROOM_NOT_FOUND' }, 404);
        return await handleSocket(request, env, roomId, 'join');
      }

      const inviteMatch = /^\/api\/rooms\/([^/]+)\/invite$/.exec(path);
      if (inviteMatch) return await handleInviteCheck(request, env, inviteMatch[1]!);

      if (path === '/config.js') return handleConfig(env);

      const joinMatch = /^\/join\/([^/]+)\/?$/.exec(path);
      if (joinMatch && request.method === 'GET') {
        const asset = await env.ASSETS.fetch(new Request(new URL('/join.html', url.origin)));
        return withHeaders(asset, { ...SECURITY_HEADERS, 'Cache-Control': 'no-store' });
      }

      return await env.ASSETS.fetch(request);
    } catch (err) {
      console.log(JSON.stringify({ event: 'worker_error', message: err instanceof Error ? err.message : 'unknown' }));
      return json({ error: 'INTERNAL' }, 500);
    }
  },
} satisfies ExportedHandler<Env>;

async function handleSocket(request: Request, env: Env, roomId: string, intent: 'create' | 'join'): Promise<Response> {
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
    return json({ error: 'Expected WebSocket upgrade' }, 426);
  }
  if (!isOriginAllowed(request.headers.get('Origin'), env)) {
    return json({ error: 'ORIGIN_NOT_ALLOWED' }, 403);
  }
  const key = clientKey(request);
  const allowed =
    intent === 'create'
      ? await createLimiter.check(`create:${key}`, env.CREATE_LIMITER)
      : await joinLimiter.check(`join:${key}`, env.JOIN_LIMITER);
  if (!allowed) return json({ error: 'RATE_LIMITED' }, 429);

  // Build a fresh internal request so clients cannot inject the internal headers.
  const headers = new Headers({
    Upgrade: 'websocket',
    [INTERNAL_HEADERS.roomId]: roomId,
    [INTERNAL_HEADERS.intent]: intent,
  });
  const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));
  return stub.fetch(new Request('https://room/connect', { headers }));
}

async function handleInviteCheck(request: Request, env: Env, roomId: string): Promise<Response> {
  if (request.method !== 'POST') return json({ error: 'Method not allowed' }, 405);
  const origin = request.headers.get('Origin');
  if (origin !== new URL(request.url).origin) return json({ error: 'ORIGIN_NOT_ALLOWED' }, 403);
  if (!(await joinLimiter.check(`invite:${clientKey(request)}`, env.JOIN_LIMITER))) {
    return json({ error: 'RATE_LIMITED' }, 429);
  }
  if (!isRoomId(roomId)) return json({ valid: false, reason: 'not_found' });
  const body = await request.text();
  if (body.length > 512) return json({ valid: false, reason: 'invalid' });

  const stub = env.ROOMS.get(env.ROOMS.idFromName(roomId));
  const res = await stub.fetch(
    new Request('https://room/invite', {
      method: 'POST',
      headers: { [INTERNAL_HEADERS.roomId]: roomId, 'Content-Type': 'application/json' },
      body,
    }),
  );
  return json(await res.json());
}

function handleConfig(env: Env): Response {
  const config = {
    extensionId: env.EXTENSION_ID && /^[a-p]{32}$/.test(env.EXTENSION_ID) ? env.EXTENSION_ID : null,
    storeUrl: env.EXTENSION_STORE_URL?.startsWith('https://') ? env.EXTENSION_STORE_URL : null,
  };
  // JSON.stringify + escaping `<` keeps this safe to embed as a script.
  const body = `window.WATCH_PARTY_CONFIG = ${JSON.stringify(config).replace(/</g, '\\u003c')};\n`;
  return new Response(body, {
    headers: {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    },
  });
}
