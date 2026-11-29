/**
 * Integration test against the real Worker + Durable Object running in workerd via
 * `wrangler dev`. Exercises origin validation, room creation, invitation checks,
 * joining, SDP/ICE relay and room teardown over actual WebSockets.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { ServerMessage } from '../../shared/signaling';
import { SAMPLE_CANDIDATE, SAMPLE_SDP } from '../fixtures';
import { SignalingClient, type SignalingEvent } from '../../src/services/signaling/signaling-client';

const PORT = 8790 + Math.floor(Math.random() * 100);
const BASE = `http://127.0.0.1:${PORT}`;
const ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
let proc: ChildProcess;

async function waitForServer(): Promise<void> {
  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE}/healthz`);
      if (res.ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('wrangler dev did not start');
}

class Client {
  messages: ServerMessage[] = [];
  closed: { code: number; reason: string } | null = null;
  private waiters: Array<() => void> = [];

  private constructor(readonly ws: WebSocket) {
    ws.on('message', (data) => {
      this.messages.push(JSON.parse(String(data)) as ServerMessage);
      this.waiters.splice(0).forEach((w) => w());
    });
    ws.on('close', (code, reason) => {
      this.closed = { code, reason: String(reason) };
      this.waiters.splice(0).forEach((w) => w());
    });
  }

  static open(path: string, origin = ORIGIN): Promise<Client> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`ws://127.0.0.1:${PORT}${path}`, { headers: { Origin: origin } });
      ws.once('open', () => resolve(new Client(ws)));
      ws.once('unexpected-response', (_req, res) => reject(new Error(`HTTP ${res.statusCode}`)));
      ws.once('error', reject);
    });
  }

  send(msg: unknown) {
    this.ws.send(JSON.stringify(msg));
  }

  async next<T extends ServerMessage['type']>(type: T, timeoutMs = 5000): Promise<Extract<ServerMessage, { type: T }>> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const found = this.messages.find((m) => m.type === type);
      if (found) {
        this.messages.splice(this.messages.indexOf(found), 1);
        return found as Extract<ServerMessage, { type: T }>;
      }
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${type}; got ${this.messages.map((m) => m.type)}`);
      await new Promise<void>((r) => {
        this.waiters.push(r);
        setTimeout(r, 100);
      });
    }
  }

  async waitClosed(timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (!this.closed && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    return this.closed;
  }
}

beforeAll(async () => {
  proc = spawn(
    'npx',
    [
      'wrangler', 'dev',
      '--config', 'cloudflare/wrangler.jsonc',
      '--port', String(PORT),
      '--ip', '127.0.0.1',
      '--var', `ALLOWED_ORIGINS:${ORIGIN}`,
      '--var', 'EXTENSION_ID:bcdefghijklmnopabcdefghijklmnopa',
      '--show-interactive-dev-session=false',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, WRANGLER_SEND_METRICS: 'false', CI: '1' } },
  );
  let output = '';
  proc.stdout?.on('data', (d) => (output += d));
  proc.stderr?.on('data', (d) => (output += d));
  try {
    await waitForServer();
  } catch (err) {
    throw new Error(`${(err as Error).message}\n${output.slice(-3000)}`);
  }
}, 60_000);

afterAll(() => {
  proc?.kill('SIGTERM');
});

describe('signaling Worker (wrangler dev)', () => {
  it('rejects WebSockets from unknown origins', async () => {
    await expect(Client.open('/ws/new', 'https://evil.example')).rejects.toThrow('HTTP 403');
  });

  it('serves the landing page and config', async () => {
    const page = await fetch(`${BASE}/join/AbCdEfGh12345678`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('watch party');
    expect(page.headers.get('content-security-policy')).toContain("script-src 'self'");
    const cfg = await (await fetch(`${BASE}/config.js`)).text();
    expect(cfg).toContain('bcdefghijklmnopabcdefghijklmnopa');
  });

  it('runs a full create → invite check → join → relay → leave flow', async () => {
    const host = await Client.open('/ws/new');
    host.send({ type: 'CREATE_ROOM', displayName: 'Alex' });
    const created = await host.next('ROOM_CREATED');
    expect(created.self.role).toBe('host');

    // Invitation check used by the landing page (same-origin POST).
    const check = await fetch(`${BASE}/api/rooms/${created.roomId}/invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: BASE },
      body: JSON.stringify({ token: created.inviteToken }),
    });
    expect(await check.json()).toMatchObject({ valid: true, hostName: 'Alex' });

    const badCheck = await fetch(`${BASE}/api/rooms/${created.roomId}/invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ token: created.inviteToken }),
    });
    expect(badCheck.status).toBe(403);

    const guest = await Client.open(`/ws/room/${created.roomId}`);
    guest.send({ type: 'JOIN_ROOM', displayName: 'Sam', inviteToken: created.inviteToken });
    const joined = await guest.next('ROOM_JOINED');
    expect(joined.self.role).toBe('guest');
    const announced = await host.next('PARTICIPANT_JOINED');
    expect(announced.participant.displayName).toBe('Sam');

    host.send({ type: 'OFFER', sdp: SAMPLE_SDP });
    expect((await guest.next('OFFER')).sdp).toBe(SAMPLE_SDP);
    guest.send({ type: 'ANSWER', sdp: SAMPLE_SDP });
    expect((await host.next('ANSWER')).from).toBe(joined.self.id);
    guest.send({ type: 'ICE_CANDIDATE', candidate: SAMPLE_CANDIDATE });
    expect((await host.next('ICE_CANDIDATE')).candidate.candidate).toBe(SAMPLE_CANDIDATE.candidate);

    // A third person with the same link is turned away.
    const third = await Client.open(`/ws/room/${created.roomId}`);
    third.send({ type: 'JOIN_ROOM', displayName: 'Eve', inviteToken: created.inviteToken });
    expect((await third.next('ERROR')).code).toBe('ROOM_FULL');

    host.send({ type: 'PING', ts: 1 });
    expect((await host.next('PONG')).ts).toBe(1);

    host.send({ type: 'LEAVE_ROOM' });
    expect((await guest.next('ROOM_ENDED')).reason).toBe('host_left');
    expect((await guest.waitClosed())?.code).toBe(4000);
  });

  it('lets a participant resume with its session token after a signaling drop', async () => {
    const host = await Client.open('/ws/new');
    host.send({ type: 'CREATE_ROOM', displayName: 'Host' });
    const created = await host.next('ROOM_CREATED');
    const guest = await Client.open(`/ws/room/${created.roomId}`);
    guest.send({ type: 'JOIN_ROOM', displayName: 'Guest', inviteToken: created.inviteToken });
    const joined = await guest.next('ROOM_JOINED');
    await host.next('PARTICIPANT_JOINED');

    guest.ws.terminate();
    expect((await host.next('PARTICIPANT_PRESENCE')).connected).toBe(false);

    const again = await Client.open(`/ws/room/${created.roomId}`);
    again.send({ type: 'JOIN_ROOM', displayName: 'Guest', sessionToken: joined.sessionToken });
    expect((await again.next('ROOM_JOINED')).resumed).toBe(true);
    expect((await host.next('PARTICIPANT_JOINED')).rejoined).toBe(true);
    host.send({ type: 'LEAVE_ROOM' });
  });

  it('reports unknown rooms', async () => {
    const c = await Client.open('/ws/room/ZZZZZZZZZZZZZZZZ');
    c.send({ type: 'JOIN_ROOM', displayName: 'X', inviteToken: 'a'.repeat(43) });
    expect((await c.next('ERROR')).code).toBe('ROOM_NOT_FOUND');
  });
});

/** `ws` WebSocket that sends the extension's Origin header, like Chrome does. */
class ExtensionOriginWebSocket extends WebSocket {
  static instances: ExtensionOriginWebSocket[] = [];
  constructor(url: string) {
    super(url, { headers: { Origin: ORIGIN } });
    ExtensionOriginWebSocket.instances.push(this);
  }
}

describe('SignalingClient against the real Worker', () => {
  const client = () =>
    new SignalingClient({
      baseUrl: BASE,
      WebSocketImpl: ExtensionOriginWebSocket as unknown as typeof globalThis.WebSocket,
      maxReconnectDelayMs: 300,
    });

  it('creates, joins, relays and transparently resumes after a dropped socket', async () => {
    const host = client();
    const created = await host.createRoom('Host');
    const guest = client();
    const guestEvents: SignalingEvent[] = [];
    guest.subscribe((e) => guestEvents.push(e));
    const joined = await guest.joinRoom(created.roomId, { inviteToken: created.inviteToken }, 'Guest');
    expect(joined.self.role).toBe('guest');

    // Kill the guest's socket without a close handshake (network drop).
    const sockets = ExtensionOriginWebSocket.instances;
    sockets[sockets.length - 1]!.terminate();
    await new Promise((r) => setTimeout(r, 2500));
    expect(guest.currentStatus).toBe('open');
    expect(guestEvents.some((e) => e.kind === 'message' && e.message.type === 'ROOM_JOINED' && e.message.resumed)).toBe(true);

    // Relay still works on the resumed socket.
    host.send({ type: 'OFFER', sdp: SAMPLE_SDP });
    await new Promise((r) => setTimeout(r, 500));
    expect(guestEvents.some((e) => e.kind === 'message' && e.message.type === 'OFFER')).toBe(true);

    // Host leaving ends the room: the guest gets a fatal close and stops reconnecting.
    host.leave();
    await new Promise((r) => setTimeout(r, 800));
    expect(guestEvents.some((e) => e.kind === 'message' && e.message.type === 'ROOM_ENDED')).toBe(true);
    expect(guest.currentStatus).toBe('closed');
  });

  it('surfaces join errors with their code', async () => {
    const host = client();
    const created = await host.createRoom('Host');
    const guest = client();
    await expect(
      guest.joinRoom(created.roomId, { inviteToken: 'b'.repeat(43) }, 'Mallory'),
    ).rejects.toMatchObject({ code: 'INVALID_INVITE' });
    host.leave();
  });
});
