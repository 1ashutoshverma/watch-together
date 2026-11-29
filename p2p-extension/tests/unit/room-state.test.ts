import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_ROOM_CONFIG, RoomState } from '../../cloudflare/durable-objects/room-state';
import { CLOSE_CODES } from '../../shared/limits';
import { generateToken } from '../../shared/ids';
import { FakeClock, FakeSocket, SAMPLE_CANDIDATE, SAMPLE_SDP } from '../fixtures';

const ROOM_ID = 'AbCdEfGh12345678';

function setup(iceServers = async () => [] as never[]) {
  const clock = new FakeClock();
  const logs: string[] = [];
  const room = new RoomState(ROOM_ID, {
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    getIceServers: iceServers,
    log: (event, data) => logs.push(JSON.stringify({ event, ...data })),
  });
  const send = (socket: FakeSocket, msg: unknown) => room.message(socket, JSON.stringify(msg));
  return { clock, room, send, logs };
}

async function createRoom(ctx: ReturnType<typeof setup>, name = 'Alex') {
  const host = new FakeSocket();
  ctx.room.connect(host, 'create');
  await ctx.send(host, { type: 'CREATE_ROOM', displayName: name });
  const created = host.last('ROOM_CREATED')!;
  return { host, created };
}

async function joinRoom(ctx: ReturnType<typeof setup>, inviteToken: string, name = 'Sam') {
  const guest = new FakeSocket();
  ctx.room.connect(guest, 'join');
  await ctx.send(guest, { type: 'JOIN_ROOM', displayName: name, inviteToken });
  return guest;
}

/** Advances time while the host sends heartbeats, as a real client would. */
async function keepAlive(ctx: ReturnType<typeof setup>, { host }: { host: FakeSocket }, ms: number) {
  const step = 60_000;
  let elapsed = 0;
  while (elapsed + step < ms) {
    ctx.clock.advance(step);
    elapsed += step;
    await ctx.send(host, { type: 'PING', ts: elapsed });
  }
  ctx.clock.advance(ms - elapsed);
}

describe('RoomState: creation and invitations', () => {
  let ctx: ReturnType<typeof setup>;
  beforeEach(() => {
    ctx = setup();
  });

  it('creates a room with server-generated tokens and host role', async () => {
    const { created } = await createRoom(ctx);
    expect(created.roomId).toBe(ROOM_ID);
    expect(created.inviteToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(created.sessionToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(created.inviteToken).not.toBe(created.sessionToken);
    expect(created.self.role).toBe('host');
    expect(created.self.displayName).toBe('Alex');
  });

  it('refuses CREATE_ROOM on a join connection (clients cannot claim host)', async () => {
    const s = new FakeSocket();
    ctx.room.connect(s, 'join');
    await ctx.send(s, { type: 'CREATE_ROOM', displayName: 'Mallory' });
    expect(s.last('ROOM_CREATED')).toBeUndefined();
    expect(s.closed?.code).toBe(CLOSE_CODES.INVALID);
    expect(ctx.room.status).toBe('empty');
  });

  it('refuses a second CREATE_ROOM for an existing room', async () => {
    await createRoom(ctx);
    const s = new FakeSocket();
    ctx.room.connect(s, 'create');
    await ctx.send(s, { type: 'CREATE_ROOM', displayName: 'Again' });
    expect(s.last('ROOM_CREATED')).toBeUndefined();
    expect(s.closed).not.toBeNull();
  });

  it('inspectInvite reports validity without consuming the invitation', async () => {
    const { host, created } = await createRoom(ctx);
    expect(ctx.room.inspectInvite(created.inviteToken)).toMatchObject({ valid: true, reason: 'ok', hostName: 'Alex' });
    expect(ctx.room.inspectInvite(generateToken())).toMatchObject({ valid: false, reason: 'invalid' });
    await keepAlive(ctx, { host }, DEFAULT_ROOM_CONFIG.inviteTtlMs + 1);
    expect(ctx.room.inspectInvite(created.inviteToken).reason).toBe('expired');
  });

  it('inspectInvite on an unknown room returns not_found', () => {
    expect(ctx.room.inspectInvite(generateToken()).reason).toBe('not_found');
  });

  it('closes sockets that never complete the handshake', () => {
    const s = new FakeSocket();
    ctx.room.connect(s, 'join');
    ctx.clock.advance(DEFAULT_ROOM_CONFIG.handshakeTimeoutMs + 1);
    expect(s.closed?.code).toBe(CLOSE_CODES.HANDSHAKE_TIMEOUT);
  });
});

describe('RoomState: joining', () => {
  let ctx: ReturnType<typeof setup>;
  beforeEach(() => {
    ctx = setup();
  });

  it('lets a guest join with the invitation and notifies the host', async () => {
    const { host, created } = await createRoom(ctx);
    const guest = await joinRoom(ctx, created.inviteToken);
    const joined = guest.last('ROOM_JOINED')!;
    expect(joined.self.role).toBe('guest');
    expect(joined.resumed).toBe(false);
    expect(joined.participants.map((p) => p.role).sort()).toEqual(['guest', 'host']);
    const notice = host.last('PARTICIPANT_JOINED')!;
    expect(notice.participant.displayName).toBe('Sam');
    expect(notice.rejoined).toBe(false);
  });

  it('rejects wrong invitation tokens and closes after repeated attempts', async () => {
    await createRoom(ctx);
    const s = new FakeSocket();
    ctx.room.connect(s, 'join');
    for (let i = 0; i < DEFAULT_ROOM_CONFIG.maxBadJoinAttempts; i++) {
      await ctx.send(s, { type: 'JOIN_ROOM', displayName: 'Eve', inviteToken: generateToken() });
    }
    expect(s.types().filter((t) => t === 'ERROR')).toHaveLength(DEFAULT_ROOM_CONFIG.maxBadJoinAttempts);
    expect(s.last('ERROR')?.code).toBe('INVALID_INVITE');
    expect(s.closed?.code).toBe(CLOSE_CODES.INVALID);
  });

  it('rejects joins to a room that does not exist', async () => {
    const s = await joinRoom(ctx, generateToken());
    expect(s.last('ERROR')?.code).toBe('ROOM_NOT_FOUND');
  });

  it('rejects expired invitations', async () => {
    const { host, created } = await createRoom(ctx);
    await keepAlive(ctx, { host }, DEFAULT_ROOM_CONFIG.inviteTtlMs + 1);
    expect(ctx.room.status).toBe('open');
    const s = await joinRoom(ctx, created.inviteToken);
    expect(s.last('ERROR')?.code).toBe('INVITE_EXPIRED');
  });

  it('enforces the two-participant limit', async () => {
    const { created } = await createRoom(ctx);
    await joinRoom(ctx, created.inviteToken);
    const third = await joinRoom(ctx, created.inviteToken, 'Third');
    expect(third.last('ERROR')?.code).toBe('ROOM_FULL');
    expect(third.closed).not.toBeNull();
  });

  it('handles simultaneous join attempts: exactly one wins', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    ctx = setup(async () => {
      calls++;
      if (calls > 1) await gate; // the guests' ICE lookups are slow
      return [];
    });
    const { created } = await createRoom(ctx);
    const a = new FakeSocket();
    const b = new FakeSocket();
    ctx.room.connect(a, 'join');
    ctx.room.connect(b, 'join');
    const pa = ctx.send(a, { type: 'JOIN_ROOM', displayName: 'A', inviteToken: created.inviteToken });
    const pb = ctx.send(b, { type: 'JOIN_ROOM', displayName: 'B', inviteToken: created.inviteToken });
    release();
    await Promise.all([pa, pb]);
    const winners = [a, b].filter((s) => s.last('ROOM_JOINED'));
    const losers = [a, b].filter((s) => s.last('ERROR')?.code === 'ROOM_FULL');
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
  });

  it('does not announce a guest to the host before the guest received ROOM_JOINED', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    ctx = setup(async () => {
      calls++;
      if (calls > 1) await gate;
      return [];
    });
    const { host, created } = await createRoom(ctx);
    const guest = new FakeSocket();
    ctx.room.connect(guest, 'join');
    const p = ctx.send(guest, { type: 'JOIN_ROOM', displayName: 'G', inviteToken: created.inviteToken });
    expect(host.last('PARTICIPANT_JOINED')).toBeUndefined();
    // Host's offer while guest is pending gets NO_PEER instead of reaching a half-joined guest.
    await ctx.send(host, { type: 'OFFER', sdp: SAMPLE_SDP });
    expect(guest.last('OFFER')).toBeUndefined();
    release();
    await p;
    expect(host.last('PARTICIPANT_JOINED')).toBeDefined();
  });

  it('includes ICE servers from the TURN provider', async () => {
    ctx = setup(async () => [{ urls: ['turn:turn.example:3478'], username: 'u', credential: 'c' }] as never[]);
    const { created } = await createRoom(ctx);
    expect(created.iceServers).toHaveLength(1);
  });

  it('still works when the TURN provider fails', async () => {
    ctx = setup(async () => {
      throw new Error('down');
    });
    const { created } = await createRoom(ctx);
    expect(created.iceServers).toEqual([]);
  });
});

describe('RoomState: relaying WebRTC signaling', () => {
  it('relays offer, answer and ICE candidates only to the other participant', async () => {
    const ctx = setup();
    const { host, created } = await createRoom(ctx);
    const guest = await joinRoom(ctx, created.inviteToken);
    const hostId = created.self.id;
    const guestId = guest.last('ROOM_JOINED')!.self.id;

    await ctx.send(host, { type: 'OFFER', sdp: SAMPLE_SDP });
    expect(guest.last('OFFER')).toMatchObject({ from: hostId, sdp: SAMPLE_SDP, reset: false });
    expect(host.last('OFFER')).toBeUndefined();

    await ctx.send(guest, { type: 'ANSWER', sdp: SAMPLE_SDP });
    expect(host.last('ANSWER')).toMatchObject({ from: guestId });

    await ctx.send(guest, { type: 'ICE_CANDIDATE', candidate: SAMPLE_CANDIDATE });
    expect(host.last('ICE_CANDIDATE')?.candidate.candidate).toBe(SAMPLE_CANDIDATE.candidate);

    await ctx.send(host, { type: 'OFFER', sdp: SAMPLE_SDP, reset: true });
    expect(guest.last('OFFER')?.reset).toBe(true);
  });

  it('forwards fallback RELAY messages to the other participant only', async () => {
    const ctx = setup();
    const { host, created } = await createRoom(ctx);
    const guest = await joinRoom(ctx, created.inviteToken);
    await ctx.send(guest, { type: 'RELAY', data: '{"hello":1}' });
    expect(host.last('RELAY')).toMatchObject({ data: '{"hello":1}' });
    expect(guest.last('RELAY')).toBeUndefined();
    await ctx.send(host, { type: 'RELAY', data: 'x'.repeat(20_000) });
    expect(host.last('ERROR')?.code).toBe('INVALID_MESSAGE');
    expect(ctx.logs.join('')).not.toContain('hello');
  });

  it('rejects malformed SDP and ICE without relaying them', async () => {
    const ctx = setup();
    const { host, created } = await createRoom(ctx);
    const guest = await joinRoom(ctx, created.inviteToken);
    await ctx.send(host, { type: 'OFFER', sdp: 'hello' });
    await ctx.send(host, { type: 'ICE_CANDIDATE', candidate: { candidate: 'candidate:x; rm -rf /' } });
    expect(guest.last('OFFER')).toBeUndefined();
    expect(guest.last('ICE_CANDIDATE')).toBeUndefined();
    expect(host.types().filter((t) => t === 'ERROR')).toHaveLength(2);
  });

  it('reports NO_PEER when offering into an empty room', async () => {
    const ctx = setup();
    const { host } = await createRoom(ctx);
    await ctx.send(host, { type: 'OFFER', sdp: SAMPLE_SDP });
    expect(host.last('ERROR')?.code).toBe('NO_PEER');
  });

  it('rejects oversize and non-JSON messages', async () => {
    const ctx = setup();
    const { host } = await createRoom(ctx);
    await ctx.room.message(host, 'x'.repeat(70 * 1024));
    expect(host.last('ERROR')?.code).toBe('MESSAGE_TOO_LARGE');
    await ctx.room.message(host, '{not json');
    expect(host.last('ERROR')?.code).toBe('INVALID_MESSAGE');
    await ctx.room.message(host, new ArrayBuffer(8));
    expect(host.last('ERROR')?.code).toBe('INVALID_MESSAGE');
  });

  it('rate-limits message floods per socket', async () => {
    const ctx = setup();
    const { host } = await createRoom(ctx);
    for (let i = 0; i < DEFAULT_ROOM_CONFIG.messageBurst + 10; i++) await ctx.send(host, { type: 'PING', ts: i });
    expect(host.sent.some((m) => m.type === 'ERROR' && m.code === 'RATE_LIMITED')).toBe(true);
    expect(host.closed?.code).toBe(CLOSE_CODES.RATE_LIMITED);
  });

  it('never logs SDP, candidates or tokens', async () => {
    const ctx = setup();
    const { host, created } = await createRoom(ctx);
    const guest = await joinRoom(ctx, created.inviteToken);
    await ctx.send(host, { type: 'OFFER', sdp: SAMPLE_SDP });
    await ctx.send(guest, { type: 'ICE_CANDIDATE', candidate: SAMPLE_CANDIDATE });
    const all = ctx.logs.join('\n');
    expect(all).not.toContain('v=0');
    expect(all).not.toContain('candidate');
    expect(all).not.toContain(created.inviteToken);
    expect(all).not.toContain(created.sessionToken);
  });
});

describe('RoomState: disconnects, reconnects and cleanup', () => {
  it('guest leaving notifies host and frees the slot', async () => {
    const ctx = setup();
    const { host, created } = await createRoom(ctx);
    const guest = await joinRoom(ctx, created.inviteToken);
    await ctx.send(guest, { type: 'LEAVE_ROOM' });
    expect(host.last('PARTICIPANT_LEFT')?.reason).toBe('left');
    expect(guest.closed?.code).toBe(CLOSE_CODES.LEFT);
    const again = await joinRoom(ctx, created.inviteToken, 'Sam2');
    expect(again.last('ROOM_JOINED')).toBeDefined();
  });

  it('host leaving ends the room for everyone', async () => {
    const ctx = setup();
    const { host, created } = await createRoom(ctx);
    const guest = await joinRoom(ctx, created.inviteToken);
    await ctx.send(host, { type: 'LEAVE_ROOM' });
    expect(guest.last('ROOM_ENDED')?.reason).toBe('host_left');
    expect(guest.closed?.code).toBe(CLOSE_CODES.ROOM_ENDED);
    expect(ctx.room.status).toBe('ended');
    expect(ctx.room.inspectInvite(created.inviteToken).reason).toBe('ended');
    expect(ctx.clock.pending).toBe(0);
  });

  it('guest reconnects with its session token within the grace period', async () => {
    const ctx = setup();
    const { host, created } = await createRoom(ctx);
    const guest = await joinRoom(ctx, created.inviteToken);
    const session = guest.last('ROOM_JOINED')!.sessionToken;
    ctx.room.disconnect(guest);
    expect(host.last('PARTICIPANT_PRESENCE')).toMatchObject({ connected: false });

    ctx.clock.advance(DEFAULT_ROOM_CONFIG.reconnectGraceMs - 1000);
    const back = new FakeSocket();
    ctx.room.connect(back, 'join');
    await ctx.send(back, { type: 'JOIN_ROOM', displayName: 'Sam', sessionToken: session });
    expect(back.last('ROOM_JOINED')?.resumed).toBe(true);
    expect(host.last('PARTICIPANT_JOINED')?.rejoined).toBe(true);
    ctx.clock.advance(DEFAULT_ROOM_CONFIG.reconnectGraceMs + 1000);
    expect(host.last('PARTICIPANT_LEFT')).toBeUndefined();
  });

  it('guest is removed after the grace period', async () => {
    const ctx = setup();
    const { host, created } = await createRoom(ctx);
    const guest = await joinRoom(ctx, created.inviteToken);
    ctx.room.disconnect(guest);
    ctx.clock.advance(DEFAULT_ROOM_CONFIG.reconnectGraceMs + 1);
    expect(host.last('PARTICIPANT_LEFT')?.reason).toBe('timeout');
  });

  it('host disconnect without return ends the room after the grace period', async () => {
    const ctx = setup();
    const { host, created } = await createRoom(ctx);
    const guest = await joinRoom(ctx, created.inviteToken);
    ctx.room.disconnect(host);
    ctx.clock.advance(DEFAULT_ROOM_CONFIG.reconnectGraceMs + 1);
    expect(guest.last('ROOM_ENDED')?.reason).toBe('host_timeout');
  });

  it('a second connection with the same session replaces the first (duplicate join prevention)', async () => {
    const ctx = setup();
    const { host, created } = await createRoom(ctx);
    const first = new FakeSocket();
    ctx.room.connect(first, 'join');
    await ctx.send(first, { type: 'JOIN_ROOM', displayName: 'H', sessionToken: created.sessionToken });
    expect(host.closed?.code).toBe(CLOSE_CODES.REPLACED);
    expect(first.last('ROOM_JOINED')?.resumed).toBe(true);
    // The stale socket's close event must not trigger a grace timer for the new one.
    ctx.room.disconnect(host);
    ctx.clock.advance(DEFAULT_ROOM_CONFIG.reconnectGraceMs + 1000);
    expect(ctx.room.status).toBe('open');
  });

  it('rejects unknown session tokens', async () => {
    const ctx = setup();
    await createRoom(ctx);
    const s = new FakeSocket();
    ctx.room.connect(s, 'join');
    await ctx.send(s, { type: 'JOIN_ROOM', displayName: 'X', sessionToken: generateToken() });
    expect(s.last('ERROR')?.code).toBe('INVALID_SESSION');
  });

  it('expires inactive rooms (no heartbeats)', async () => {
    const ctx = setup();
    const { host } = await createRoom(ctx);
    ctx.clock.advance(DEFAULT_ROOM_CONFIG.idleTimeoutMs + 1);
    expect(host.last('ROOM_ENDED')?.reason).toBe('inactive');
  });

  it('heartbeats keep the room alive until its maximum lifetime', async () => {
    const ctx = setup();
    const { host } = await createRoom(ctx);
    const step = 60_000;
    let elapsed = 0;
    while (elapsed < DEFAULT_ROOM_CONFIG.maxRoomLifetimeMs - step) {
      ctx.clock.advance(step);
      elapsed += step;
      // refill tokens are plenty at this rate
      await ctx.send(host, { type: 'PING', ts: elapsed });
    }
    expect(host.last('ROOM_ENDED')).toBeUndefined();
    ctx.clock.advance(step * 2);
    expect(host.last('ROOM_ENDED')?.reason).toBe('expired');
  });

  it('rejects connections after the room ended', async () => {
    const ctx = setup();
    const { host } = await createRoom(ctx);
    await ctx.send(host, { type: 'LEAVE_ROOM' });
    const s = new FakeSocket();
    ctx.room.connect(s, 'join');
    expect(s.last('ROOM_ENDED')).toBeDefined();
    expect(s.closed?.code).toBe(CLOSE_CODES.ROOM_ENDED);
  });
});
