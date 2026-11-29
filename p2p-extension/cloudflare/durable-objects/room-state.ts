/**
 * Ephemeral room state machine for one watch-party room.
 *
 * Pure TypeScript with injected clock/timers so it can be unit-tested without the
 * Workers runtime. Everything lives in memory: nothing is written to Durable Object
 * storage, KV, D1 or any database. When the Durable Object is evicted the room is gone.
 */
import {
  parseClientMessage,
  type ClientMessage,
  type IceServer,
  type InviteStatus,
  type Participant,
  type Role,
  type RoomEndReason,
  type ServerMessage,
  type SignalingErrorCode,
} from '../../shared/signaling';
import { CLOSE_CODES, ROOM_DEFAULTS } from '../../shared/limits';
import { generateToken, shortId, timingSafeEqual } from '../../shared/ids';

export interface RoomSocket {
  send(data: string): void;
  close(code: number, reason: string): void;
}

export type ConnectIntent = 'create' | 'join';

export interface RoomConfig {
  maxParticipants: number;
  inviteTtlMs: number;
  maxRoomLifetimeMs: number;
  reconnectGraceMs: number;
  idleTimeoutMs: number;
  handshakeTimeoutMs: number;
  /** Token bucket per socket. */
  messageBurst: number;
  messageRefillPerSecond: number;
  /** Wrong invite tokens tolerated per socket before it is closed. */
  maxBadJoinAttempts: number;
  /** Malformed messages tolerated per socket before it is closed. */
  maxInvalidMessages: number;
}

export const DEFAULT_ROOM_CONFIG: RoomConfig = {
  ...ROOM_DEFAULTS,
  messageBurst: 120,
  messageRefillPerSecond: 20,
  maxBadJoinAttempts: 3,
  maxInvalidMessages: 10,
};

type TimerHandle = unknown;

export interface RoomDeps {
  now(): number;
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
  /** Returns ICE servers (e.g. short-lived TURN credentials). May be empty. */
  getIceServers(): Promise<IceServer[]>;
  /** Structured, non-sensitive event log. Never receives SDP, candidates or tokens. */
  log?(event: string, data?: Record<string, string | number | boolean>): void;
}

interface Connection {
  socket: RoomSocket;
  intent: ConnectIntent;
  participantId: string | null;
  handshakeTimer: TimerHandle | null;
  tokens: number;
  lastRefill: number;
  badJoinAttempts: number;
  invalidMessages: number;
  rateStrikes: number;
}

interface ParticipantRecord {
  id: string;
  role: Role;
  displayName: string;
  sessionToken: string;
  conn: Connection | null;
  /** False while the join handshake is still in flight; peers are not told about it yet. */
  ready: boolean;
  graceTimer: TimerHandle | null;
}

export type RoomStatus = 'empty' | 'open' | 'ended';

export class RoomState {
  status: RoomStatus = 'empty';
  private inviteToken: string | null = null;
  private inviteExpiresAt = 0;
  private expiresAt = 0;
  private readonly participants = new Map<string, ParticipantRecord>();
  private readonly connections = new Map<RoomSocket, Connection>();
  private lifetimeTimer: TimerHandle | null = null;
  private idleTimer: TimerHandle | null = null;

  constructor(
    readonly roomId: string,
    private readonly deps: RoomDeps,
    private readonly config: RoomConfig = DEFAULT_ROOM_CONFIG,
  ) {}

  // -------------------------------------------------------------------------
  // Public API used by the Durable Object
  // -------------------------------------------------------------------------

  get connectionCount(): number {
    return this.connections.size;
  }

  get participantCount(): number {
    return this.participants.size;
  }

  connect(socket: RoomSocket, intent: ConnectIntent): void {
    if (this.status === 'ended') {
      this.sendRaw(socket, { type: 'ROOM_ENDED', reason: 'expired' });
      socket.close(CLOSE_CODES.ROOM_ENDED, 'Room ended');
      return;
    }
    const conn: Connection = {
      socket,
      intent,
      participantId: null,
      handshakeTimer: null,
      tokens: this.config.messageBurst,
      lastRefill: this.deps.now(),
      badJoinAttempts: 0,
      invalidMessages: 0,
      rateStrikes: 0,
    };
    conn.handshakeTimer = this.deps.setTimeout(() => {
      if (!conn.participantId && this.connections.has(socket)) {
        this.closeConnection(conn, CLOSE_CODES.HANDSHAKE_TIMEOUT, 'Handshake timeout');
      }
    }, this.config.handshakeTimeoutMs);
    this.connections.set(socket, conn);
  }

  async message(socket: RoomSocket, raw: unknown): Promise<void> {
    const conn = this.connections.get(socket);
    if (!conn) return;

    if (!this.consumeToken(conn)) {
      conn.rateStrikes++;
      this.sendError(conn, 'RATE_LIMITED', 'Too many messages');
      if (conn.rateStrikes >= 5) this.closeConnection(conn, CLOSE_CODES.RATE_LIMITED, 'Rate limited');
      return;
    }

    const parsed = parseClientMessage(raw);
    if (!parsed.ok) {
      conn.invalidMessages++;
      this.sendError(conn, parsed.error === 'Message too large' ? 'MESSAGE_TOO_LARGE' : 'INVALID_MESSAGE', parsed.error);
      if (conn.invalidMessages >= this.config.maxInvalidMessages) {
        this.closeConnection(conn, CLOSE_CODES.INVALID, 'Too many invalid messages');
      }
      return;
    }

    if (conn.participantId) this.touchIdle();

    const msg = parsed.value;
    if (!conn.participantId) {
      await this.handleHandshake(conn, msg);
      return;
    }
    this.handleInRoom(conn, conn.participantId, msg);
  }

  disconnect(socket: RoomSocket): void {
    const conn = this.connections.get(socket);
    if (!conn) return;
    this.connections.delete(socket);
    if (conn.handshakeTimer) this.deps.clearTimeout(conn.handshakeTimer);

    const participant = conn.participantId ? this.participants.get(conn.participantId) : undefined;
    if (!participant || participant.conn !== conn || this.status !== 'open') return;

    participant.conn = null;
    this.broadcast({ type: 'PARTICIPANT_PRESENCE', participantId: participant.id, connected: false }, participant.id);
    this.log('participant_disconnected', { role: participant.role });

    participant.graceTimer = this.deps.setTimeout(() => {
      participant.graceTimer = null;
      if (participant.conn || !this.participants.has(participant.id)) return;
      if (participant.role === 'host') this.endRoom('host_timeout');
      else this.removeParticipant(participant.id, 'timeout');
    }, this.config.reconnectGraceMs);
  }

  /** Used by the invitation landing page. Does not consume or reveal the token. */
  inspectInvite(token: string): InviteStatus {
    if (this.status === 'empty') return { valid: false, reason: 'not_found' };
    if (this.status === 'ended') return { valid: false, reason: 'ended' };
    if (!this.inviteToken || !timingSafeEqual(token, this.inviteToken)) return { valid: false, reason: 'invalid' };
    if (this.deps.now() > this.inviteExpiresAt) return { valid: false, reason: 'expired' };
    const host = [...this.participants.values()].find((p) => p.role === 'host');
    const base = { hostName: host?.displayName, expiresAt: this.inviteExpiresAt };
    if (this.participants.size >= this.config.maxParticipants) return { valid: false, reason: 'full', ...base };
    return { valid: true, reason: 'ok', ...base };
  }

  // -------------------------------------------------------------------------
  // Handshake
  // -------------------------------------------------------------------------

  private async handleHandshake(conn: Connection, msg: ClientMessage): Promise<void> {
    switch (msg.type) {
      case 'CREATE_ROOM':
        return this.handleCreate(conn, msg.displayName);
      case 'JOIN_ROOM':
        if (msg.sessionToken) return this.handleResume(conn, msg.sessionToken);
        return this.handleJoin(conn, msg.inviteToken!, msg.displayName);
      case 'PING':
        this.send(conn, { type: 'PONG', ts: msg.ts, serverTime: this.deps.now() });
        return;
      default:
        this.sendError(conn, 'NOT_IN_ROOM', 'Join a room first');
    }
  }

  private async handleCreate(conn: Connection, displayName: string): Promise<void> {
    if (conn.intent !== 'create' || this.status !== 'empty') {
      this.sendError(conn, 'INVALID_MESSAGE', 'Cannot create this room');
      this.closeConnection(conn, CLOSE_CODES.INVALID, 'Cannot create room');
      return;
    }
    const now = this.deps.now();
    this.status = 'open';
    this.inviteToken = generateToken();
    this.inviteExpiresAt = now + this.config.inviteTtlMs;
    this.expiresAt = now + this.config.maxRoomLifetimeMs;
    this.lifetimeTimer = this.deps.setTimeout(() => this.endRoom('expired'), this.config.maxRoomLifetimeMs);
    this.touchIdle();

    const host = this.addParticipant(conn, 'host', displayName);
    this.log('room_created');

    const iceServers = await this.safeIceServers();
    if (!this.isStillAttached(host, conn)) return;
    host.ready = true;
    this.send(conn, {
      type: 'ROOM_CREATED',
      roomId: this.roomId,
      inviteToken: this.inviteToken,
      sessionToken: host.sessionToken,
      self: this.publicParticipant(host),
      expiresAt: this.expiresAt,
      iceServers,
    });
  }

  private async handleJoin(conn: Connection, inviteToken: string, displayName: string): Promise<void> {
    if (!this.rejectIfNotOpen(conn)) return;

    if (!this.inviteToken || !timingSafeEqual(inviteToken, this.inviteToken)) {
      conn.badJoinAttempts++;
      this.sendError(conn, 'INVALID_INVITE', 'This invitation is not valid');
      if (conn.badJoinAttempts >= this.config.maxBadJoinAttempts) {
        this.closeConnection(conn, CLOSE_CODES.INVALID, 'Invalid invitation');
      }
      return;
    }
    if (this.deps.now() > this.inviteExpiresAt) {
      this.sendError(conn, 'INVITE_EXPIRED', 'This invitation has expired');
      this.closeConnection(conn, CLOSE_CODES.INVALID, 'Invitation expired');
      return;
    }
    // Capacity check and slot assignment are synchronous, so simultaneous joins
    // cannot both succeed (the Durable Object processes events one at a time and
    // the slot is taken before the first `await`).
    if (this.participants.size >= this.config.maxParticipants) {
      this.sendError(conn, 'ROOM_FULL', 'This watch party is full');
      this.closeConnection(conn, CLOSE_CODES.INVALID, 'Room full');
      return;
    }

    const guest = this.addParticipant(conn, 'guest', displayName);
    this.log('participant_joined', { role: 'guest' });

    const iceServers = await this.safeIceServers();
    if (!this.isStillAttached(guest, conn)) return;
    guest.ready = true;
    this.send(conn, {
      type: 'ROOM_JOINED',
      roomId: this.roomId,
      sessionToken: guest.sessionToken,
      self: this.publicParticipant(guest),
      participants: this.publicParticipants(),
      expiresAt: this.expiresAt,
      iceServers,
      resumed: false,
    });
    this.broadcast({ type: 'PARTICIPANT_JOINED', participant: this.publicParticipant(guest), rejoined: false }, guest.id);
  }

  private async handleResume(conn: Connection, sessionToken: string): Promise<void> {
    if (!this.rejectIfNotOpen(conn)) return;
    const participant = [...this.participants.values()].find((p) => timingSafeEqual(p.sessionToken, sessionToken));
    if (!participant) {
      this.sendError(conn, 'INVALID_SESSION', 'Session is no longer valid');
      this.closeConnection(conn, CLOSE_CODES.INVALID, 'Invalid session');
      return;
    }

    // Duplicate join prevention: the newest connection for a participant wins.
    if (participant.conn && participant.conn !== conn) {
      const old = participant.conn;
      old.participantId = null;
      this.closeConnection(old, CLOSE_CODES.REPLACED, 'Replaced by a newer connection');
    }
    if (participant.graceTimer) {
      this.deps.clearTimeout(participant.graceTimer);
      participant.graceTimer = null;
    }
    participant.conn = conn;
    participant.ready = false;
    conn.participantId = participant.id;
    this.clearHandshakeTimer(conn);
    this.log('participant_resumed', { role: participant.role });

    const iceServers = await this.safeIceServers();
    if (!this.isStillAttached(participant, conn)) return;
    participant.ready = true;
    this.send(conn, {
      type: 'ROOM_JOINED',
      roomId: this.roomId,
      sessionToken: participant.sessionToken,
      self: this.publicParticipant(participant),
      participants: this.publicParticipants(),
      expiresAt: this.expiresAt,
      iceServers,
      resumed: true,
    });
    this.broadcast(
      { type: 'PARTICIPANT_JOINED', participant: this.publicParticipant(participant), rejoined: true },
      participant.id,
    );
  }

  // -------------------------------------------------------------------------
  // In-room messages
  // -------------------------------------------------------------------------

  private handleInRoom(conn: Connection, participantId: string, msg: ClientMessage): void {
    const self = this.participants.get(participantId);
    if (!self || self.conn !== conn) return;

    switch (msg.type) {
      case 'CREATE_ROOM':
      case 'JOIN_ROOM':
        this.sendError(conn, 'ALREADY_IN_ROOM', 'Already in this room');
        return;
      case 'PING':
        this.send(conn, { type: 'PONG', ts: msg.ts, serverTime: this.deps.now() });
        return;
      case 'LEAVE_ROOM':
        if (self.role === 'host') {
          this.endRoom('host_left');
        } else {
          this.removeParticipant(self.id, 'left');
          this.closeConnection(conn, CLOSE_CODES.LEFT, 'Left room');
        }
        return;
      case 'RELAY':
        // Forward only; never stored or logged.
        if (self.ready) this.broadcast({ type: 'RELAY', from: self.id, data: msg.data }, self.id);
        return;
      case 'OFFER':
      case 'ANSWER':
      case 'ICE_CANDIDATE': {
        if (!self.ready) return;
        const relay: ServerMessage =
          msg.type === 'OFFER'
            ? { type: 'OFFER', from: self.id, sdp: msg.sdp, reset: msg.reset ?? false }
            : msg.type === 'ANSWER'
              ? { type: 'ANSWER', from: self.id, sdp: msg.sdp }
              : { type: 'ICE_CANDIDATE', from: self.id, candidate: msg.candidate };
        const delivered = this.broadcast(relay, self.id);
        if (delivered === 0 && msg.type !== 'ICE_CANDIDATE') {
          this.sendError(conn, 'NO_PEER', 'The other participant is not connected');
        }
        return;
      }
    }
  }

  // -------------------------------------------------------------------------
  // Lifecycle helpers
  // -------------------------------------------------------------------------

  endRoom(reason: RoomEndReason): void {
    if (this.status === 'ended') return;
    this.status = 'ended';
    this.log('room_ended', { reason });
    for (const conn of [...this.connections.values()]) {
      this.send(conn, { type: 'ROOM_ENDED', reason });
      this.closeConnection(conn, CLOSE_CODES.ROOM_ENDED, 'Room ended');
    }
    for (const p of this.participants.values()) {
      if (p.graceTimer) this.deps.clearTimeout(p.graceTimer);
    }
    this.participants.clear();
    this.inviteToken = null;
    if (this.lifetimeTimer) this.deps.clearTimeout(this.lifetimeTimer);
    if (this.idleTimer) this.deps.clearTimeout(this.idleTimer);
    this.lifetimeTimer = null;
    this.idleTimer = null;
  }

  private removeParticipant(id: string, reason: 'left' | 'timeout'): void {
    const p = this.participants.get(id);
    if (!p) return;
    if (p.graceTimer) this.deps.clearTimeout(p.graceTimer);
    this.participants.delete(id);
    this.log('participant_left', { role: p.role, reason });
    this.broadcast({ type: 'PARTICIPANT_LEFT', participantId: id, reason }, id);
  }

  private addParticipant(conn: Connection, role: Role, displayName: string): ParticipantRecord {
    const record: ParticipantRecord = {
      id: shortId(),
      role,
      displayName,
      sessionToken: generateToken(),
      conn,
      ready: false,
      graceTimer: null,
    };
    this.participants.set(record.id, record);
    conn.participantId = record.id;
    this.clearHandshakeTimer(conn);
    return record;
  }

  private rejectIfNotOpen(conn: Connection): boolean {
    if (this.status === 'empty') {
      this.sendError(conn, 'ROOM_NOT_FOUND', 'This watch party does not exist or has expired');
      this.closeConnection(conn, CLOSE_CODES.INVALID, 'Room not found');
      return false;
    }
    if (this.status === 'ended') {
      this.sendError(conn, 'ROOM_ENDED', 'This watch party has ended');
      this.closeConnection(conn, CLOSE_CODES.ROOM_ENDED, 'Room ended');
      return false;
    }
    return true;
  }

  private isStillAttached(p: ParticipantRecord, conn: Connection): boolean {
    return this.status === 'open' && this.participants.get(p.id) === p && p.conn === conn;
  }

  private touchIdle(): void {
    if (this.status !== 'open') return;
    if (this.idleTimer) this.deps.clearTimeout(this.idleTimer);
    this.idleTimer = this.deps.setTimeout(() => this.endRoom('inactive'), this.config.idleTimeoutMs);
  }

  private consumeToken(conn: Connection): boolean {
    const now = this.deps.now();
    const elapsed = Math.max(0, now - conn.lastRefill) / 1000;
    conn.tokens = Math.min(this.config.messageBurst, conn.tokens + elapsed * this.config.messageRefillPerSecond);
    conn.lastRefill = now;
    if (conn.tokens < 1) return false;
    conn.tokens -= 1;
    return true;
  }

  private async safeIceServers(): Promise<IceServer[]> {
    try {
      return await this.deps.getIceServers();
    } catch {
      this.log('ice_servers_unavailable');
      return [];
    }
  }

  private clearHandshakeTimer(conn: Connection): void {
    if (conn.handshakeTimer) this.deps.clearTimeout(conn.handshakeTimer);
    conn.handshakeTimer = null;
  }

  private closeConnection(conn: Connection, code: number, reason: string): void {
    this.connections.delete(conn.socket);
    this.clearHandshakeTimer(conn);
    try {
      conn.socket.close(code, reason);
    } catch {
      /* already closed */
    }
  }

  private publicParticipant(p: ParticipantRecord): Participant {
    return { id: p.id, role: p.role, displayName: p.displayName, connected: p.conn !== null };
  }

  private publicParticipants(): Participant[] {
    return [...this.participants.values()].filter((p) => p.ready || p.conn).map((p) => this.publicParticipant(p));
  }

  /** Sends to every ready, connected participant except `exceptId`. Returns delivery count. */
  private broadcast(msg: ServerMessage, exceptId?: string): number {
    let delivered = 0;
    for (const p of this.participants.values()) {
      if (p.id === exceptId || !p.conn || !p.ready) continue;
      this.send(p.conn, msg);
      delivered++;
    }
    return delivered;
  }

  private send(conn: Connection, msg: ServerMessage): void {
    this.sendRaw(conn.socket, msg);
  }

  private sendRaw(socket: RoomSocket, msg: ServerMessage): void {
    try {
      socket.send(JSON.stringify(msg));
    } catch {
      /* socket closed */
    }
  }

  private sendError(conn: Connection, code: SignalingErrorCode, message: string): void {
    this.send(conn, { type: 'ERROR', code, message });
  }

  private log(event: string, data?: Record<string, string | number | boolean>): void {
    this.deps.log?.(event, { room: this.roomId.slice(0, 4), ...data });
  }
}
