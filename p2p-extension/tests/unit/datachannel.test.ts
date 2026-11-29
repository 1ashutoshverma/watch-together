import { describe, expect, it } from 'vitest';
import { PeerChannel } from '../../src/services/datachannel/peer-channel';
import { SeenIds, decodePeerMessage, encodePeerMessage } from '../../src/services/datachannel/protocol';

class FakeDataChannel {
  readyState: RTCDataChannelState = 'connecting';
  binaryType = 'blob';
  sent: string[] = [];
  peer: FakeDataChannel | null = null;
  onopen: (() => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((e: { data: unknown }) => void) | null = null;
  send(data: string) {
    if (this.readyState !== 'open') throw new Error('not open');
    this.sent.push(data);
    this.peer?.onmessage?.({ data });
  }
  open() {
    this.readyState = 'open';
    this.onopen?.();
  }
  close() {
    this.readyState = 'closed';
    this.onclose?.();
  }
}

function pair() {
  const a = new FakeDataChannel();
  const b = new FakeDataChannel();
  a.peer = b;
  b.peer = a;
  const ca = new PeerChannel();
  const cb = new PeerChannel();
  ca.attach(a as unknown as RTCDataChannel);
  cb.attach(b as unknown as RTCDataChannel);
  return { a, b, ca, cb };
}

describe('data channel protocol', () => {
  it('round-trips chat between peers', () => {
    const { a, b, ca, cb } = pair();
    a.open();
    b.open();
    const got: string[] = [];
    cb.on('message', (m) => m.type === 'CHAT_MESSAGE' && got.push(m.payload.text));
    ca.send('CHAT_MESSAGE', { text: 'Starting the movie now' });
    expect(got).toEqual(['Starting the movie now']);
  });

  it('drops duplicate message ids', () => {
    const { cb } = pair();
    let count = 0;
    cb.on('message', () => count++);
    const raw = JSON.stringify({ v: 1, id: 'abc', type: 'CHAT_MESSAGE', ts: 1, payload: { text: 'hi' } });
    cb.receive(raw);
    cb.receive(raw);
    expect(count).toBe(1);
  });

  it('rejects invalid, oversized and binary messages', () => {
    const { cb } = pair();
    const errors: string[] = [];
    cb.on('invalid', (e) => errors.push(e));
    cb.receive('nope');
    cb.receive(JSON.stringify({ v: 1, id: 'x', type: 'CHAT_MESSAGE', ts: 1, payload: { text: '' } }));
    cb.receive(JSON.stringify({ v: 1, id: 'y', type: 'DELETE_EVERYTHING', ts: 1, payload: {} }));
    cb.receive(JSON.stringify({ v: 2, id: 'z', type: 'CHAT_MESSAGE', ts: 1, payload: { text: 'hi' } }));
    cb.receive('x'.repeat(20_000));
    cb.receive(new ArrayBuffer(4));
    expect(errors).toHaveLength(6);
  });

  it('refuses to encode messages above the size limit', () => {
    expect(() =>
      encodePeerMessage({ v: 1, id: 'a', type: 'CHAT_MESSAGE', ts: 1, payload: { text: 'é'.repeat(9000) } }),
    ).toThrow('MESSAGE_TOO_LARGE');
  });

  it('validates playback snapshots', () => {
    const bad = decodePeerMessage(
      JSON.stringify({ v: 1, id: 'a', type: 'SEEK', ts: 1, payload: { snapshot: { platform: 'youtube', time: -5 } } }),
    );
    expect(bad.ok).toBe(false);
  });

  it('queues chat while disconnected and flushes when a channel opens', () => {
    const ca = new PeerChannel();
    const first = new FakeDataChannel();
    ca.attach(first as unknown as RTCDataChannel);
    ca.send('CHAT_MESSAGE', { text: 'queued' }, { queue: true });
    ca.send('HEARTBEAT', { t0: 1 }); // not queued
    expect(first.sent).toHaveLength(0);
    first.close();
    const second = new FakeDataChannel();
    ca.attach(second as unknown as RTCDataChannel);
    second.open();
    expect(second.sent.map((s) => JSON.parse(s).type)).toEqual(['CHAT_MESSAGE']);
  });

  it('reports channel state transitions', () => {
    const { a, ca } = pair();
    const states: string[] = [];
    ca.on('state', (s) => states.push(s));
    a.open();
    a.close();
    expect(states).toEqual(['open', 'closed']);
  });

  it('SeenIds evicts the oldest ids', () => {
    const s = new SeenIds(2);
    expect(s.add('a')).toBe(true);
    expect(s.add('b')).toBe(true);
    expect(s.add('a')).toBe(false);
    s.add('c');
    expect(s.add('a')).toBe(true);
  });
});
