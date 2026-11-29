/**
 * WebSocket client for the Cloudflare signaling service.
 *
 * Owned by the side panel (the long-lived extension context during a party; MV3 service
 * workers can be suspended at any time). Handles heartbeats, exponential-backoff
 * reconnection and session resumption with the per-participant session token.
 */
import { FATAL_CLOSE_CODES } from '../../../shared/limits';
import {
  parseServerMessage,
  type ClientMessage,
  type ServerMessage,
  type ServerMessageOf,
} from '../../../shared/signaling';

export type SignalingStatus = 'idle' | 'connecting' | 'open' | 'reconnecting' | 'closed';

export interface SignalingClientOptions {
  /** e.g. https://watch-party.example.workers.dev */
  baseUrl: string;
  WebSocketImpl?: typeof WebSocket;
  heartbeatIntervalMs?: number;
  heartbeatTimeoutMs?: number;
  maxReconnectDelayMs?: number;
  /** Give up reconnecting after this long. */
  reconnectWindowMs?: number;
  now?: () => number;
}

export type SignalingEvent =
  | { kind: 'message'; message: ServerMessage }
  | { kind: 'status'; status: SignalingStatus }
  | { kind: 'fatal'; code: number; reason: string };

type Listener = (event: SignalingEvent) => void;

export class SignalingError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export class SignalingClient {
  private ws: WebSocket | null = null;
  private status: SignalingStatus = 'idle';
  private readonly listeners = new Set<Listener>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private lastPongAt = 0;
  private attempt = 0;
  private disconnectedSince = 0;
  private stopped = false;
  /** Path + resume info for reconnects (set once we are in a room). */
  private resume: { roomId: string; sessionToken: string; displayName: string } | null = null;

  private readonly WS: typeof WebSocket;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly maxReconnectDelayMs: number;
  private readonly reconnectWindowMs: number;
  private readonly now: () => number;

  constructor(private readonly options: SignalingClientOptions) {
    this.WS = options.WebSocketImpl ?? WebSocket;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 20_000;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? 50_000;
    this.maxReconnectDelayMs = options.maxReconnectDelayMs ?? 10_000;
    // Slightly shorter than the server's 5-minute grace period, so a resume can still succeed.
    this.reconnectWindowMs = options.reconnectWindowMs ?? 4.5 * 60_000;
    this.now = options.now ?? Date.now;
  }

  get currentStatus(): SignalingStatus {
    return this.status;
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Opens /ws/new and creates a room. */
  async createRoom(displayName: string): Promise<ServerMessageOf<'ROOM_CREATED'>> {
    await this.open('/ws/new');
    const created = await this.request({ type: 'CREATE_ROOM', displayName }, 'ROOM_CREATED');
    this.resume = { roomId: created.roomId, sessionToken: created.sessionToken, displayName };
    return created;
  }

  /** Joins with an invitation token, or resumes with a session token. */
  async joinRoom(
    roomId: string,
    auth: { inviteToken: string } | { sessionToken: string },
    displayName: string,
  ): Promise<ServerMessageOf<'ROOM_JOINED'>> {
    await this.open(`/ws/room/${roomId}`);
    const joined = await this.request({ type: 'JOIN_ROOM', displayName, ...auth }, 'ROOM_JOINED');
    this.resume = { roomId, sessionToken: joined.sessionToken, displayName };
    return joined;
  }

  send(message: ClientMessage): boolean {
    if (!this.ws || this.ws.readyState !== this.WS.OPEN) return false;
    this.ws.send(JSON.stringify(message));
    return true;
  }

  /** Drops the socket and immediately resumes the session on a new one. */
  forceReconnect(): void {
    if (!this.resume || this.stopped) return;
    this.attempt = 0;
    if (this.ws) this.ws.close(4998, 'reconnect');
    else this.scheduleReconnect();
  }

  /** Graceful leave: tells the server, then closes without reconnecting. */
  leave(): void {
    this.send({ type: 'LEAVE_ROOM' });
    this.close();
  }

  close(): void {
    this.stopped = true;
    this.resume = null;
    this.clearTimers();
    const ws = this.ws;
    this.ws = null;
    if (ws && ws.readyState <= this.WS.OPEN) ws.close(1000, 'bye');
    this.setStatus('closed');
  }

  // -------------------------------------------------------------------------

  private open(path: string): Promise<void> {
    this.stopped = false;
    this.setStatus(this.status === 'reconnecting' ? 'reconnecting' : 'connecting');
    const url = this.options.baseUrl.replace(/^http/, 'ws').replace(/\/+$/, '') + path;
    return new Promise((resolve, reject) => {
      let settled = false;
      const ws = new this.WS(url);
      this.ws = ws;
      const connectTimeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        ws.close();
        reject(new SignalingError('CONNECT_TIMEOUT', 'Could not reach the signaling service'));
      }, 10_000);

      ws.onopen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimeout);
        this.lastPongAt = this.now();
        this.startHeartbeat();
        resolve();
      };
      ws.onmessage = (ev) => this.onMessage(ev.data);
      ws.onerror = () => {
        if (settled) return;
        settled = true;
        clearTimeout(connectTimeout);
        reject(new SignalingError('CONNECT_FAILED', 'Could not reach the signaling service'));
      };
      ws.onclose = (ev) => {
        clearTimeout(connectTimeout);
        if (!settled) {
          settled = true;
          reject(new SignalingError('CONNECT_FAILED', ev.reason || 'Connection closed'));
        }
        if (this.ws === ws) this.onClose(ev.code, ev.reason);
      };
    });
  }

  /** Sends a handshake message and waits for the expected reply (or an ERROR). */
  private request<T extends ServerMessage['type']>(message: ClientMessage, expect: T): Promise<ServerMessageOf<T>> {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        unsubscribe();
        reject(new SignalingError('TIMEOUT', 'The signaling service did not respond'));
      }, 10_000);
      const unsubscribe = this.subscribe((ev) => {
        if (ev.kind === 'fatal') {
          clearTimeout(timeout);
          unsubscribe();
          reject(new SignalingError('CLOSED', ev.reason || 'Connection closed'));
          return;
        }
        if (ev.kind !== 'message') return;
        if (ev.message.type === expect) {
          clearTimeout(timeout);
          unsubscribe();
          this.attempt = 0;
          this.setStatus('open');
          resolve(ev.message as ServerMessageOf<T>);
        } else if (ev.message.type === 'ERROR' || ev.message.type === 'ROOM_ENDED') {
          clearTimeout(timeout);
          unsubscribe();
          const code = ev.message.type === 'ERROR' ? ev.message.code : 'ROOM_ENDED';
          const text = ev.message.type === 'ERROR' ? ev.message.message : 'This watch party has ended';
          reject(new SignalingError(code, text));
        }
      });
      if (!this.send(message)) {
        clearTimeout(timeout);
        unsubscribe();
        reject(new SignalingError('CONNECT_FAILED', 'Not connected'));
      }
    });
  }

  private onMessage(data: unknown): void {
    const parsed = parseServerMessage(data);
    if (!parsed.ok) return; // ignore anything malformed
    if (parsed.value.type === 'PONG') {
      this.lastPongAt = this.now();
      return;
    }
    this.emit({ kind: 'message', message: parsed.value });
  }

  private onClose(code: number, reason: string): void {
    this.clearTimers();
    this.ws = null;
    if (this.stopped) return;
    if (FATAL_CLOSE_CODES.has(code) || !this.resume) {
      this.stopped = true;
      this.setStatus('closed');
      this.emit({ kind: 'fatal', code, reason });
      return;
    }
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (this.stopped || !this.resume) return;
    if (this.attempt === 0) this.disconnectedSince = this.now();
    if (this.now() - this.disconnectedSince > this.reconnectWindowMs) {
      this.stopped = true;
      this.setStatus('closed');
      this.emit({ kind: 'fatal', code: 0, reason: 'Lost connection to the signaling service' });
      return;
    }
    this.setStatus('reconnecting');
    const base = Math.min(this.maxReconnectDelayMs, 500 * 2 ** this.attempt);
    const delay = base / 2 + Math.random() * (base / 2);
    this.attempt++;
    this.reconnectTimer = setTimeout(async () => {
      this.reconnectTimer = null;
      const resume = this.resume;
      if (!resume || this.stopped) return;
      try {
        await this.joinRoom(resume.roomId, { sessionToken: resume.sessionToken }, resume.displayName);
      } catch (err) {
        const code = err instanceof SignalingError ? err.code : '';
        if (['INVALID_SESSION', 'ROOM_NOT_FOUND', 'ROOM_ENDED'].includes(code)) {
          this.stopped = true;
          this.clearTimers();
          this.ws?.close();
          this.ws = null;
          this.setStatus('closed');
          this.emit({ kind: 'fatal', code: 4000, reason: (err as Error).message });
          return;
        }
        // Transient failure. Closing the socket routes through onClose, which schedules
        // the next attempt; if the socket is already gone, schedule directly.
        if (this.ws) this.ws.close();
        else if (!this.reconnectTimer) this.scheduleReconnect();
      }
    }, delay);
  }

  private startHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      if (this.now() - this.lastPongAt > this.heartbeatTimeoutMs) {
        // Half-open connection: force a reconnect.
        this.ws?.close(4999, 'heartbeat timeout');
        return;
      }
      this.send({ type: 'PING', ts: this.now() });
    }, this.heartbeatIntervalMs);
  }

  private clearTimers(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.heartbeatTimer = null;
    this.reconnectTimer = null;
  }

  private setStatus(status: SignalingStatus): void {
    if (this.status === status) return;
    this.status = status;
    this.emit({ kind: 'status', status });
  }

  private emit(event: SignalingEvent): void {
    for (const l of [...this.listeners]) l(event);
  }
}
