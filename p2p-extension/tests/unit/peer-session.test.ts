import { describe, expect, it, vi } from 'vitest';
import { PeerSession, type PeerSignal } from '../../src/services/webrtc/peer-session';
import { SAMPLE_CANDIDATE, SAMPLE_SDP } from '../fixtures';

class FakeTransceiver {
  sender = { replaceTrack: vi.fn() };
  currentDirection: RTCRtpTransceiverDirection | null = null;
  constructor(
    public direction: RTCRtpTransceiverDirection,
    kind: 'audio' | 'video',
  ) {
    this.receiver = { track: { kind } };
  }
  receiver: { track: { kind: string } };
}

class FakePC {
  static last: FakePC;
  transceivers: FakeTransceiver[] = [];
  channels: string[] = [];
  signalingState: RTCSignalingState = 'stable';
  connectionState: RTCPeerConnectionState = 'new';
  iceConnectionState = 'new';
  localDescription: { type: string; sdp: string } | null = null;
  remoteDescription: { type: string; sdp: string } | null = null;
  added: unknown[] = [];
  restarts = 0;
  closed = false;
  onicecandidate: any = null;
  onnegotiationneeded: any = null;
  ontrack: any = null;
  ondatachannel: any = null;
  onconnectionstatechange: any = null;
  oniceconnectionstatechange: any = null;
  constructor(readonly config: RTCConfiguration) {
    FakePC.last = this;
  }
  addTransceiver(kind: 'audio' | 'video', init: { direction: RTCRtpTransceiverDirection }) {
    const t = new FakeTransceiver(init.direction, kind);
    this.transceivers.push(t);
    return t;
  }
  getTransceivers() {
    return this.transceivers;
  }
  createDataChannel(label: string) {
    this.channels.push(label);
    return { label };
  }
  async setLocalDescription() {
    if (this.signalingState === 'have-remote-offer') {
      this.localDescription = { type: 'answer', sdp: SAMPLE_SDP };
      this.signalingState = 'stable';
    } else {
      this.localDescription = { type: 'offer', sdp: SAMPLE_SDP };
      this.signalingState = 'have-local-offer';
    }
  }
  async setRemoteDescription(d: { type: string; sdp: string }) {
    this.remoteDescription = d;
    if (d.type === 'offer') {
      this.signalingState = 'have-remote-offer';
      if (this.transceivers.length === 0) {
        this.transceivers.push(new FakeTransceiver('recvonly', 'audio'), new FakeTransceiver('recvonly', 'video'));
      }
    } else {
      this.signalingState = 'stable';
    }
  }
  async addIceCandidate(c: unknown) {
    this.added.push(c);
  }
  restartIce() {
    this.restarts++;
  }
  async getStats() {
    return new Map();
  }
  close() {
    this.closed = true;
  }
}

function make(role: 'host' | 'guest', extra: Partial<ConstructorParameters<typeof PeerSession>[0]> = {}) {
  const signals: PeerSignal[] = [];
  const session = new PeerSession({
    role,
    iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
    signal: (m) => signals.push(m),
    RTCPeerConnectionImpl: FakePC as unknown as typeof RTCPeerConnection,
    MediaStreamImpl: class {
      tracks: unknown[] = [];
      getTracks() {
        return this.tracks;
      }
      addTrack(t: unknown) {
        this.tracks.push(t);
      }
    } as unknown as typeof MediaStream,
    ...extra,
  });
  return { session, signals, pc: FakePC.last };
}

describe('PeerSession', () => {
  it('host negotiates audio + video sendrecv transceivers and a data channel up front (no tracks needed)', () => {
    const { pc, session } = make('host');
    expect(pc.transceivers.map((t) => t.direction)).toEqual(['sendrecv', 'sendrecv']);
    expect(pc.channels).toEqual(['watch-party']);
    expect(session.audioSender).not.toBeNull();
    expect(session.videoSender).not.toBeNull();
    expect(pc.config.iceServers).toEqual([{ urls: 'stun:stun.l.google.com:19302' }]);
    session.close();
  });

  it('host sends an offer on negotiationneeded; the first offer of a reset session is flagged', async () => {
    const { pc, signals, session } = make('host', { reset: true });
    await pc.onnegotiationneeded();
    expect(signals[0]).toMatchObject({ type: 'OFFER', reset: true });
    pc.signalingState = 'stable';
    await pc.onnegotiationneeded();
    expect((signals[1] as { reset?: boolean }).reset).toBeUndefined();
    session.close();
  });

  it('guest answers and flips received transceivers to sendrecv so it can send later without renegotiating', async () => {
    const { pc, signals, session } = make('guest');
    await session.handleDescription('offer', SAMPLE_SDP);
    expect(signals.at(-1)?.type).toBe('ANSWER');
    expect(pc.transceivers.map((t) => t.direction)).toEqual(['sendrecv', 'sendrecv']);
    expect(session.audioSender).toBe(pc.transceivers[0]!.sender);
    session.close();
  });

  it('buffers ICE candidates until the remote description is set (trickle ICE)', async () => {
    const { pc, session } = make('guest');
    await session.handleCandidate(SAMPLE_CANDIDATE);
    expect(pc.added).toHaveLength(0);
    await session.handleDescription('offer', SAMPLE_SDP);
    expect(pc.added).toHaveLength(1);
    session.close();
  });

  it('forwards local candidates to signaling', () => {
    const { pc, signals, session } = make('host');
    pc.onicecandidate({ candidate: { toJSON: () => ({ ...SAMPLE_CANDIDATE }) } });
    expect(signals.at(-1)).toMatchObject({ type: 'ICE_CANDIDATE', candidate: { candidate: SAMPLE_CANDIDATE.candidate } });
    session.close();
  });

  it('impolite host ignores a colliding offer (perfect negotiation)', async () => {
    const { pc, signals, session } = make('host');
    await pc.onnegotiationneeded(); // host has a local offer outstanding
    await session.handleDescription('offer', SAMPLE_SDP);
    expect(signals.filter((s) => s.type === 'ANSWER')).toHaveLength(0);
    session.close();
  });

  it('restarts ICE on failure, and gives up after the configured attempts', () => {
    const { pc, session } = make('host', { maxIceRestarts: 2 });
    const events: string[] = [];
    session.subscribe((e) => events.push(e.kind === 'failed' ? `failed:${e.reason}` : e.kind));
    for (let i = 0; i < 3; i++) {
      pc.connectionState = 'failed';
      pc.onconnectionstatechange();
    }
    expect(pc.restarts).toBe(2);
    expect(events).toContain('failed:ice-failed');
    session.close();
  });

  it('reports a timeout when no connection is established', async () => {
    vi.useFakeTimers();
    const { session } = make('host', { connectTimeoutMs: 1000 });
    const events: string[] = [];
    session.subscribe((e) => events.push(e.kind === 'failed' ? `failed:${e.reason}` : e.kind));
    vi.advanceTimersByTime(1100);
    expect(events).toContain('failed:timeout');
    session.close();
    vi.useRealTimers();
  });

  it('can force relay-only ICE for TURN testing', () => {
    const { pc, session } = make('host', { iceTransportPolicy: 'relay' });
    expect(pc.config.iceTransportPolicy).toBe('relay');
    session.close();
  });
});
