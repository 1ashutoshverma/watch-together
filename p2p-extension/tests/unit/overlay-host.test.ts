import { describe, expect, it, vi } from 'vitest';
import { OverlayHost, toOverlayView } from '../../src/services/extension/overlay-host';
import { OVERLAY_PORT_NAME, overlayViewSchema } from '../../src/services/extension/overlay-protocol';
import type { RoomSession, RoomSnapshot } from '../../src/services/room/room-session';

const EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';
const PARTY_TAB = 7;

function snapshot(patch: Partial<RoomSnapshot> = {}): RoomSnapshot {
  return {
    phase: 'connected',
    role: 'host',
    roomId: 'r',
    inviteUrl: null,
    selfName: 'Alex',
    selfId: 's',
    peer: { id: 'p', name: 'Sam', role: 'guest', signalingConnected: true, camera: 'on', mic: 'muted', playerAttached: true },
    signaling: 'open' as RoomSnapshot['signaling'],
    peerConnection: 'connected',
    channel: 'open',
    route: 'direct',
    remoteStream: null,
    media: { camera: 'off', mic: 'on', cameraDeviceId: null, micDeviceId: null, cameras: [], mics: [], localStream: null, error: null },
    chat: [
      { kind: 'system', id: 'a', text: 'Sam joined', ts: 1, tone: 'info' },
      { kind: 'message', id: 'b', from: 'peer', name: 'Sam', text: 'hi', ts: 2, status: 'delivered' },
      { kind: 'message', id: 'c', from: 'self', name: 'Alex', text: 'hey', ts: 3, status: 'sent' },
    ],
    playback: { attachedTabId: null, local: null, peer: null, mode: 'host', canControl: true, diverged: false, drift: null, playBlocked: false, suggestion: null },
    error: null,
    endedReason: null,
    everConnected: true,
    link: 'direct',
    toast: null,
    ...patch,
  } as RoomSnapshot;
}

function fakeSession(snap: RoomSnapshot) {
  let current = snap;
  const listeners = new Set<() => void>();
  const session = {
    getSnapshot: () => current,
    subscribe: (l: () => void) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    toggleMic: vi.fn(async () => {}),
    toggleCamera: vi.fn(async () => {}),
    sendChat: vi.fn(),
    resync: vi.fn(),
    openYouTube: vi.fn(async () => {}),
    openPeerVideo: vi.fn(),
  };
  return {
    session: session as unknown as RoomSession,
    spies: session,
    set(next: RoomSnapshot) {
      current = next;
      for (const l of listeners) l();
    },
  };
}

function fakeChrome() {
  const connect: Array<(p: chrome.runtime.Port) => void> = [];
  const sent: Array<{ tabId: number; message: unknown }> = [];
  const api = {
    runtime: {
      id: EXT_ID,
      getURL: (p: string) => `chrome-extension://${EXT_ID}${p}`,
      onConnect: { addListener: (f: (p: chrome.runtime.Port) => void) => connect.push(f), removeListener: () => {} },
      onMessage: { addListener: () => {}, removeListener: () => {} },
    },
    tabs: {
      sendMessage: vi.fn(async (tabId: number, message: unknown) => {
        sent.push({ tabId, message });
      }),
      onUpdated: { addListener: () => {}, removeListener: () => {} },
    },
  };
  return { api: api as unknown as typeof chrome, connect, sent };
}

function fakePort(tabId: number, url = `chrome-extension://${EXT_ID}/overlay.html`) {
  const listeners: Array<(m: unknown) => void> = [];
  const posted: unknown[] = [];
  const port = {
    name: OVERLAY_PORT_NAME,
    sender: { id: EXT_ID, url, tab: { id: tabId } },
    postMessage: (m: unknown) => posted.push(m),
    disconnect: vi.fn(),
    onMessage: { addListener: (f: (m: unknown) => void) => listeners.push(f) },
    onDisconnect: { addListener: () => {} },
  };
  return { port: port as unknown as chrome.runtime.Port, posted, receive: (m: unknown) => listeners.forEach((f) => f(m)), disconnect: port.disconnect };
}

class FakeRTC {
  onicecandidate: unknown = null;
  onconnectionstatechange: unknown = null;
  addTransceiver() {
    return { sender: { track: null, replaceTrack: async () => {} } };
  }
  async createOffer() {
    return { type: 'offer', sdp: 'v=0' };
  }
  localDescription: { sdp: string } | null = null;
  async setLocalDescription() {
    this.localDescription = { sdp: 'v=0' };
  }
  close() {}
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe('toOverlayView', () => {
  it('maps the room to plain data the drawer can render', () => {
    const view = toOverlayView(snapshot());
    expect(overlayViewSchema.safeParse(view).success).toBe(true);
    expect(view.peer).toEqual({ name: 'Sam', mic: 'muted', camera: 'on', reconnecting: false });
    expect(view.self).toEqual({ name: 'Alex', mic: 'on', camera: 'off' });
    expect(view.connection).toEqual({ text: 'Connected', tone: 'ok' });
    expect(view.chat).toHaveLength(3);
  });

  it('shows reconnecting and server-only states', () => {
    expect(toOverlayView(snapshot({ phase: 'connecting' })).connection.text).toBe('Reconnecting');
    expect(toOverlayView(snapshot({ link: 'server' })).connection.text).toBe('Chat & sync only');
    expect(toOverlayView(snapshot({ peerConnection: 'disconnected' })).peer?.reconnecting).toBe(true);
  });
});

describe('OverlayHost', () => {
  it('enables the drawer in the party tab and disables it when the party ends', async () => {
    const { session, set } = fakeSession(snapshot());
    const { api, sent } = fakeChrome();
    const host = new OverlayHost(session, PARTY_TAB, api, FakeRTC as unknown as typeof RTCPeerConnection);
    await tick();
    expect(sent.at(-1)).toEqual({ tabId: PARTY_TAB, message: { type: 'WP_DRAWER', enabled: true, peerMessages: 1 } });

    set(snapshot({ phase: 'ended' }));
    await tick();
    expect(sent.at(-1)).toEqual({ tabId: PARTY_TAB, message: { type: 'WP_DRAWER', enabled: false, peerMessages: 1 } });
    host.dispose();
  });

  it('accepts the overlay only from the party tab, then relays view and actions', async () => {
    const { session, spies } = fakeSession(snapshot());
    const { api, connect } = fakeChrome();
    const host = new OverlayHost(session, PARTY_TAB, api, FakeRTC as unknown as typeof RTCPeerConnection);

    const stranger = fakePort(99);
    connect.forEach((f) => f(stranger.port));
    expect(stranger.disconnect).toHaveBeenCalled();

    const fake = fakePort(PARTY_TAB, 'https://evil.example/overlay.html');
    connect.forEach((f) => f(fake.port));
    expect(fake.disconnect).toHaveBeenCalled();

    const overlay = fakePort(PARTY_TAB);
    connect.forEach((f) => f(overlay.port));
    await tick();
    expect(overlay.disconnect).not.toHaveBeenCalled();
    expect(overlay.posted.find((m) => (m as { type: string }).type === 'view')).toBeTruthy();
    expect(overlay.posted.find((m) => (m as { type: string }).type === 'sdp')).toMatchObject({ description: { type: 'offer' } });

    overlay.receive({ type: 'toggle-mic' });
    overlay.receive({ type: 'chat', text: 'from the drawer' });
    overlay.receive({ type: 'chat', text: '' }); // invalid: ignored
    overlay.receive({ type: 'nonsense' });
    expect(spies.toggleMic).toHaveBeenCalledTimes(1);
    expect(spies.sendChat).toHaveBeenCalledExactlyOnceWith('from the drawer');
    host.dispose();
  });
});
