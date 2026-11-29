import { DurableObject } from 'cloudflare:workers';
import { isToken } from '../../shared/ids';
import { LIMITS } from '../../shared/limits';
import type { IceServer } from '../../shared/signaling';
import type { Env } from '../worker/env';
import { clampInt, fetchTurnIceServers } from '../worker/turn';
import { DEFAULT_ROOM_CONFIG, RoomState, type ConnectIntent, type RoomSocket } from './room-state';

/** Internal headers set by the Worker. Never trusted from the public request. */
export const INTERNAL_HEADERS = {
  roomId: 'X-WP-Room-Id',
  intent: 'X-WP-Intent',
} as const;

/**
 * One Durable Object instance per room. Holds the room in memory only:
 * `this.ctx.storage` is never used, so no room data is persisted. Uses ordinary
 * (non-hibernating) WebSockets so the in-memory state lives exactly as long as
 * the connections do.
 */
export class WatchPartyRoom extends DurableObject<Env> {
  private room: RoomState | null = null;

  override async fetch(request: Request): Promise<Response> {
    const roomId = request.headers.get(INTERNAL_HEADERS.roomId);
    if (!roomId) return new Response('Bad request', { status: 400 });
    const room = this.getRoom(roomId);
    const url = new URL(request.url);

    if (url.pathname === '/connect') {
      if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
        return new Response('Expected WebSocket', { status: 426 });
      }
      const intent: ConnectIntent = request.headers.get(INTERNAL_HEADERS.intent) === 'create' ? 'create' : 'join';
      const pair = new WebSocketPair();
      const [client, server] = [pair[0], pair[1]];
      server.accept();

      const socket: RoomSocket = {
        send: (data) => server.send(data),
        close: (code, reason) => server.close(code, reason),
      };
      room.connect(socket, intent);
      server.addEventListener('message', (event) => {
        const data = event.data;
        if (typeof data === 'string' && data.length > LIMITS.MAX_SIGNAL_MESSAGE_BYTES * 2) {
          // Avoid even parsing absurdly large frames.
          void room.message(socket, '');
          return;
        }
        void room.message(socket, data);
      });
      const onGone = () => room.disconnect(socket);
      server.addEventListener('close', onGone);
      server.addEventListener('error', onGone);

      return new Response(null, { status: 101, webSocket: client });
    }

    if (url.pathname === '/invite' && request.method === 'POST') {
      const body = (await request.json().catch(() => null)) as { token?: unknown } | null;
      const token = body?.token;
      if (!isToken(token)) return Response.json({ valid: false, reason: 'invalid' });
      return Response.json(room.inspectInvite(token));
    }

    return new Response('Not found', { status: 404 });
  }

  private getRoom(roomId: string): RoomState {
    if (this.room) return this.room;
    const env = this.env;
    this.room = new RoomState(
      roomId,
      {
        now: () => Date.now(),
        setTimeout: (fn, ms) => setTimeout(fn, ms),
        clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
        getIceServers: (): Promise<IceServer[]> => fetchTurnIceServers(env),
        log: (event, data) => console.log(JSON.stringify({ event, ...data })),
      },
      {
        ...DEFAULT_ROOM_CONFIG,
        maxParticipants: clampInt(env.MAX_PARTICIPANTS, DEFAULT_ROOM_CONFIG.maxParticipants, 2, 2),
        inviteTtlMs: clampInt(env.INVITE_TTL_MINUTES, DEFAULT_ROOM_CONFIG.inviteTtlMs / 60_000, 5, 24 * 60) * 60_000,
        maxRoomLifetimeMs:
          clampInt(env.ROOM_MAX_LIFETIME_MINUTES, DEFAULT_ROOM_CONFIG.maxRoomLifetimeMs / 60_000, 10, 24 * 60) * 60_000,
      },
    );
    return this.room;
  }
}
