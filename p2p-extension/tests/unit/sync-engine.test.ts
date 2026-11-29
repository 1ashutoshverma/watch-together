import { beforeEach, describe, expect, it } from 'vitest';
import { SyncEngine, type PlayerControl, type SyncNotice } from '../../src/services/synchronization/sync-engine';
import { ClockSync } from '../../src/services/synchronization/clock-sync';
import type { PlaybackSnapshot } from '../../src/types/playback';
import type { AnyPeerMessage, PeerMessageType } from '../../src/services/datachannel/protocol';

class FakePlayer implements PlayerControl {
  attached = true;
  state: PlaybackSnapshot;
  calls: string[] = [];
  opened: Array<{ videoId: string | null; at: number }> = [];

  constructor(private readonly now: () => number) {
    this.state = snap({ at: now() });
  }
  isAttached() {
    return this.attached;
  }
  getSnapshot() {
    if (!this.attached) return null;
    const s = this.state;
    const elapsed = s.paused ? 0 : (this.now() - s.at) / 1000;
    return { ...s, time: s.time + elapsed * s.rate, at: this.now() };
  }
  private rebase() {
    this.state = { ...this.getSnapshot()!, at: this.now() };
  }
  play() {
    this.rebase();
    this.state.paused = false;
    this.calls.push('play');
  }
  pause() {
    this.rebase();
    this.state.paused = true;
    this.calls.push('pause');
  }
  seek(t: number) {
    this.rebase();
    this.state.time = t;
    this.calls.push(`seek:${t.toFixed(2)}`);
  }
  setRate(r: number) {
    this.rebase();
    this.state.rate = r;
    this.calls.push(`rate:${r.toFixed(3)}`);
  }
  openVideo(s: PlaybackSnapshot, at: number) {
    this.opened.push({ videoId: s.videoId, at });
  }
}

function snap(p: Partial<PlaybackSnapshot> = {}): PlaybackSnapshot {
  return {
    platform: 'youtube',
    videoId: 'dQw4w9WgXcQ',
    url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    title: 'Test video',
    time: 0,
    duration: 600,
    paused: true,
    rate: 1,
    buffering: false,
    ad: false,
    at: 0,
    ...p,
  };
}

let seq = 0;
function msg<T extends PeerMessageType>(type: T, payload: unknown, ts = 0): AnyPeerMessage {
  return { v: 1, id: `m${seq++}`, type, ts, payload } as AnyPeerMessage;
}

function setup(role: 'host' | 'guest', mode: 'host' | 'shared' = 'host', clock = new ClockSync()) {
  let now = 1_000_000;
  const time = { get: () => now, advance: (ms: number) => (now += ms) };
  const sent: Array<{ type: string; payload: any }> = [];
  const notices: SyncNotice[] = [];
  const player = new FakePlayer(time.get);
  const engine = new SyncEngine({
    role,
    mode,
    now: time.get,
    player,
    clock,
    send: (type, payload) => sent.push({ type, payload }),
    onNotice: (n) => notices.push(n),
  });
  return { engine, player, sent, notices, time };
}

describe('SyncEngine — host', () => {
  it('broadcasts local play/pause/seek with a snapshot', () => {
    const { engine, player, sent, time } = setup('host');
    player.state = snap({ paused: false, time: 10, at: time.get() });
    engine.handleLocalEvent({ kind: 'play', snapshot: player.getSnapshot()! });
    engine.handleLocalEvent({ kind: 'seek', snapshot: { ...player.getSnapshot()!, time: 42 } });
    engine.handleLocalEvent({ kind: 'pause', snapshot: player.getSnapshot()! });
    expect(sent.map((s) => s.type)).toEqual(['PLAY', 'SEEK', 'PAUSE']);
    expect(sent[1]!.payload.snapshot.time).toBe(42);
  });

  it('broadcasts authoritative PLAYBACK_STATE periodically', () => {
    const { engine, sent, time } = setup('host');
    engine.tick();
    time.advance(500);
    engine.tick();
    time.advance(2000);
    engine.tick();
    const states = sent.filter((s) => s.type === 'PLAYBACK_STATE');
    expect(states).toHaveLength(2);
    expect(states[0]!.payload.authoritative).toBe(true);
  });

  it('rejects guest commands in host-only mode and re-asserts its state', () => {
    const { engine, player, sent } = setup('host', 'host');
    engine.handleRemote(msg('PAUSE', { snapshot: snap({ time: 99 }) }));
    expect(player.calls).toEqual([]);
    expect(sent.at(-1)?.type).toBe('PLAYBACK_STATE');
  });

  it('applies guest commands in shared mode', () => {
    const { engine, player, time } = setup('host', 'shared');
    player.state = snap({ paused: true, time: 5, at: time.get() });
    engine.handleRemote(msg('PLAY', { snapshot: snap({ paused: false, time: 30, at: time.get() }) }));
    expect(player.calls).toContain('play');
    expect(player.calls.some((c) => c.startsWith('seek:30'))).toBe(true);
  });

  it('answers SYNC_REQUEST (late joiner) with its state', () => {
    const { engine, sent } = setup('host');
    engine.handleRemote(msg('SYNC_REQUEST', {}));
    expect(sent.at(-1)).toMatchObject({ type: 'PLAYBACK_STATE', payload: { authoritative: true } });
  });

  it('announces control mode changes', () => {
    const { engine, sent } = setup('host');
    engine.setMode('shared');
    expect(sent.at(-1)).toEqual({ type: 'CONTROL_MODE', payload: { mode: 'shared' } });
  });
});

describe('SyncEngine — guest', () => {
  let ctx: ReturnType<typeof setup>;
  beforeEach(() => {
    ctx = setup('guest');
  });

  it('applies host PLAY at the latency-compensated position', () => {
    const { engine, player, time } = ctx;
    const sentAt = time.get();
    time.advance(400); // message took 400 ms to arrive
    engine.handleRemote(msg('PLAY', { snapshot: snap({ paused: false, time: 100, at: sentAt }) }));
    expect(player.calls).toContain('play');
    const seek = player.calls.find((c) => c.startsWith('seek:'))!;
    expect(Number(seek.split(':')[1])).toBeCloseTo(100.4, 1);
  });

  it('converts host timestamps using the clock offset', () => {
    const clock = new ClockSync();
    // Remote clock is 5 s ahead: t0=0, t1=5050 (remote), t2=100 → offset 5000.
    clock.addSample(0, 5050, 100);
    const c = setup('guest', 'host', clock);
    const hostNow = c.time.get() + 5000;
    c.engine.handleRemote(msg('PLAY', { snapshot: snap({ paused: false, time: 50, at: hostNow }) }));
    const seek = c.player.calls.find((x) => x.startsWith('seek:'))!;
    expect(Number(seek.split(':')[1])).toBeCloseTo(50, 1);
  });

  it('ignores drift under the threshold', () => {
    const { engine, player, time } = ctx;
    engine.handleRemote(msg('PLAYBACK_STATE', { snapshot: snap({ paused: false, time: 10, at: time.get() }), authoritative: true }));
    player.state = snap({ paused: false, time: 10.2, at: time.get() });
    time.advance(2000);
    engine.tick();
    expect(player.calls).toEqual([]);
  });

  it('gently adjusts playback rate for medium drift, then restores it', () => {
    const { engine, player, time } = ctx;
    engine.handleRemote(msg('PLAYBACK_STATE', { snapshot: snap({ paused: false, time: 10, at: time.get() }), authoritative: true }));
    player.state = snap({ paused: false, time: 10.6, at: time.get() }); // 0.6 s ahead
    time.advance(2000);
    engine.tick();
    expect(player.calls).toEqual(['rate:0.950']);
    // Catch up: put the player exactly on the host position.
    player.state = { ...player.getSnapshot()!, time: engine.expectedTime(), rate: 0.95 };
    time.advance(500);
    engine.tick();
    expect(player.calls.at(-1)).toBe('rate:1.000');
  });

  it('speeds up when behind', () => {
    const { engine, player, time } = ctx;
    engine.handleRemote(msg('PLAYBACK_STATE', { snapshot: snap({ paused: false, time: 10, at: time.get() }), authoritative: true }));
    player.state = snap({ paused: false, time: 9.5, at: time.get() });
    time.advance(2000);
    engine.tick();
    expect(player.calls).toEqual(['rate:1.050']);
  });

  it('seeks when drift exceeds the jump threshold', () => {
    const { engine, player, time } = ctx;
    engine.handleRemote(msg('PLAYBACK_STATE', { snapshot: snap({ paused: false, time: 10, at: time.get() }), authoritative: true }));
    player.state = snap({ paused: false, time: 4, at: time.get() });
    time.advance(2000);
    engine.tick();
    const seek = player.calls.find((c) => c.startsWith('seek:'))!;
    expect(Number(seek.split(':')[1])).toBeCloseTo(12, 1);
  });

  it('matches paused state from the host', () => {
    const { engine, player, time } = ctx;
    player.state = snap({ paused: false, time: 20, at: time.get() });
    engine.handleRemote(msg('PLAYBACK_STATE', { snapshot: snap({ paused: true, time: 20, at: time.get() }), authoritative: true }));
    time.advance(2000);
    engine.tick();
    expect(player.calls).toContain('pause');
  });

  it('does not reconcile during ads or buffering', () => {
    const { engine, player, time } = ctx;
    engine.handleRemote(msg('PLAYBACK_STATE', { snapshot: snap({ paused: false, time: 100, at: time.get() }), authoritative: true }));
    player.state = snap({ paused: false, time: 3, at: time.get(), ad: true });
    time.advance(2000);
    engine.tick();
    player.state = snap({ paused: false, time: 3, at: time.get(), buffering: true });
    time.advance(2000);
    engine.tick();
    expect(player.calls).toEqual([]);
  });

  it('opens the host video when on a different video', () => {
    const { engine, player, time } = ctx;
    engine.handleRemote(msg('VIDEO_CHANGED', { snapshot: snap({ videoId: 'aaaaaaaaaaa', paused: false, time: 5, at: time.get() }) }));
    expect(player.opened[0]?.videoId).toBe('aaaaaaaaaaa');
  });

  it('asks the user to open YouTube when no tab is attached', () => {
    const { engine, player, notices, time } = ctx;
    player.attached = false;
    engine.handleRemote(msg('PLAYBACK_STATE', { snapshot: snap({ paused: false, time: 5, at: time.get() }), authoritative: true }));
    expect(notices.some((n) => n.kind === 'need-player')).toBe(true);
  });

  it('reverts local changes in host-only mode (blocked) without broadcasting', () => {
    const { engine, player, sent, notices, time } = ctx;
    engine.handleRemote(msg('PLAYBACK_STATE', { snapshot: snap({ paused: false, time: 50, at: time.get() }), authoritative: true }));
    player.state = snap({ paused: true, time: 50, at: time.get() }); // user hit pause
    engine.handleLocalEvent({ kind: 'pause', snapshot: player.getSnapshot()! });
    expect(notices.some((n) => n.kind === 'control-blocked')).toBe(true);
    expect(player.calls).toContain('play');
    expect(sent.filter((s) => s.type === 'PAUSE')).toHaveLength(0);
  });

  it('does not treat a matching local event as a violation (e.g. user clicked play while host plays)', () => {
    const { engine, player, notices, time } = ctx;
    engine.handleRemote(msg('PLAYBACK_STATE', { snapshot: snap({ paused: false, time: 50, at: time.get() }), authoritative: true }));
    player.state = snap({ paused: false, time: 50.1, at: time.get() });
    engine.handleLocalEvent({ kind: 'play', snapshot: player.getSnapshot()! });
    expect(notices.filter((n) => n.kind === 'control-blocked')).toHaveLength(0);
  });

  it('broadcasts its own commands in shared mode', () => {
    const c = setup('guest', 'shared');
    c.player.state = snap({ paused: false, time: 70, at: c.time.get() });
    c.engine.handleLocalEvent({ kind: 'seek', snapshot: c.player.getSnapshot()! });
    expect(c.sent.at(-1)?.type).toBe('SEEK');
  });

  it('does not echo applied remote commands back (no event loop)', () => {
    const { engine, player, sent, time } = ctx;
    engine.handleRemote(msg('PLAY', { snapshot: snap({ paused: false, time: 10, at: time.get() }) }));
    engine.handleRemote(msg('SEEK', { snapshot: snap({ paused: false, time: 20, at: time.get() }) }));
    // Remote commands never produce outgoing commands.
    expect(sent.filter((s) => ['PLAY', 'PAUSE', 'SEEK', 'RATE'].includes(s.type))).toHaveLength(0);
    expect(player.calls.length).toBeGreaterThan(0);
  });

  it('pauses sync while the guest watches a different video, and resyncs on demand', () => {
    const { engine, player, notices, time } = ctx;
    engine.handleRemote(msg('PLAYBACK_STATE', { snapshot: snap({ paused: false, time: 10, at: time.get() }), authoritative: true }));
    player.state = snap({ videoId: 'bbbbbbbbbbb', paused: false, time: 0, at: time.get() });
    engine.handleLocalEvent({ kind: 'video', snapshot: player.getSnapshot()! });
    expect(engine.isDiverged).toBe(true);
    expect(notices.some((n) => n.kind === 'diverged' && n.diverged)).toBe(true);
    time.advance(5000);
    engine.tick();
    expect(player.opened).toHaveLength(0);
    engine.resync();
    expect(player.opened[0]?.videoId).toBe('dQw4w9WgXcQ');
  });

  it('follows CONTROL_MODE from the host', () => {
    const { engine, notices } = ctx;
    engine.handleRemote(msg('CONTROL_MODE', { mode: 'shared' }));
    expect(engine.canControl).toBe(true);
    expect(notices.at(-1)).toEqual({ kind: 'mode-changed', mode: 'shared' });
  });

  it('requests state when the data channel opens (late joiner)', () => {
    const { engine, sent } = ctx;
    engine.onPeerReady();
    expect(sent.at(-1)?.type).toBe('SYNC_REQUEST');
  });

  it('reports peer ad transitions', () => {
    const { engine, notices, time } = ctx;
    engine.handleRemote(msg('PLAYBACK_STATE', { snapshot: snap({ ad: true, at: time.get() }), authoritative: true }));
    engine.handleRemote(msg('PLAYBACK_STATE', { snapshot: snap({ ad: false, at: time.get() }), authoritative: true }));
    expect(notices.filter((n) => n.kind === 'peer-ad').map((n) => (n as { ad: boolean }).ad)).toEqual([true, false]);
  });
});

describe('ClockSync', () => {
  it('uses the lowest-RTT sample', () => {
    const c = new ClockSync();
    c.addSample(0, 1100, 400); // rtt 400, offset 900
    c.addSample(1000, 2025, 1050); // rtt 50, offset 1000
    expect(c.rttMs).toBe(50);
    expect(c.offsetMs).toBe(1000);
    expect(c.toLocal(5000)).toBe(4000);
  });
});

describe('SyncEngine — ads (one participant blocks ads, the other sees them)', () => {
  it('host pauses while the guest watches an ad, then both continue from there', () => {
    const { engine, player, sent, time } = setup('host');
    player.state = snap({ paused: false, time: 100, at: time.get() });
    engine.handleRemote(msg('PLAYBACK_STATE', { snapshot: snap({ paused: false, time: 0, ad: true, at: time.get() }), authoritative: false }));
    engine.tick();
    expect(player.calls).toEqual(['pause']);
    expect(engine.isHoldingForAd).toBe(true);
    expect(sent.at(-1)).toMatchObject({ type: 'PLAYBACK_STATE', payload: { snapshot: { paused: true }, authoritative: true } });

    time.advance(15_000); // ad plays; host stays paused
    engine.tick();
    expect(player.calls).toEqual(['pause']);
    expect(player.getSnapshot()!.time).toBeCloseTo(100, 0);

    engine.handleRemote(msg('PLAYBACK_STATE', { snapshot: snap({ paused: false, time: 100, at: time.get() }), authoritative: false }));
    engine.tick();
    expect(player.calls).toEqual(['pause', 'play']);
    expect(engine.isHoldingForAd).toBe(false);
    expect(sent.at(-1)).toMatchObject({ type: 'PLAYBACK_STATE', payload: { snapshot: { paused: false } } });
  });

  it('guest pauses while the host watches an ad and never jumps to the ad clock', () => {
    const { engine, player, time } = setup('guest');
    engine.handleRemote(msg('PLAYBACK_STATE', { snapshot: snap({ paused: false, time: 200, at: time.get() }), authoritative: true }));
    player.state = snap({ paused: false, time: 200, at: time.get() });
    time.advance(2000);
    engine.tick();
    player.calls = [];

    // Host's ad starts: the adapter reports the title position (202), not the ad's 0:00.
    engine.handleRemote(msg('PLAYBACK_STATE', { snapshot: snap({ paused: false, time: 202, ad: true, at: time.get() }), authoritative: true }));
    engine.tick();
    expect(player.calls).toEqual(['pause']);
    for (let i = 0; i < 10; i++) {
      time.advance(2000);
      engine.tick();
    }
    expect(player.calls).toEqual(['pause']); // held, no seeks

    engine.handleRemote(msg('PLAYBACK_STATE', { snapshot: snap({ paused: false, time: 202, at: time.get() }), authoritative: true }));
    engine.tick();
    expect(player.calls).toContain('play');
    expect(player.calls.some((c) => c.startsWith('seek:0'))).toBe(false);
    expect(player.getSnapshot()!.time).toBeCloseTo(202, 0);
  });

  it('lets the waiting participant override the hold by pressing play', () => {
    const { engine, player, time } = setup('host');
    player.state = snap({ paused: false, time: 50, at: time.get() });
    engine.handleRemote(msg('PLAYBACK_STATE', { snapshot: snap({ paused: false, ad: true, at: time.get() }), authoritative: false }));
    engine.tick();
    player.state = { ...player.getSnapshot()!, paused: false };
    engine.handleLocalEvent({ kind: 'play', snapshot: player.getSnapshot()! });
    time.advance(2000);
    engine.tick();
    expect(player.calls).toEqual(['pause']); // not paused again
    expect(engine.isHoldingForAd).toBe(false);
  });

  it('does not hold when already paused, so it does not start playing after the ad', () => {
    const { engine, player, time } = setup('host');
    player.state = snap({ paused: true, time: 50, at: time.get() });
    engine.handleRemote(msg('PLAYBACK_STATE', { snapshot: snap({ ad: true, at: time.get() }), authoritative: false }));
    engine.tick();
    engine.handleRemote(msg('PLAYBACK_STATE', { snapshot: snap({ at: time.get() }), authoritative: false }));
    engine.tick();
    expect(player.calls).toEqual([]);
  });
});
