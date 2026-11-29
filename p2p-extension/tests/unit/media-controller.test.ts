import { describe, expect, it, vi } from 'vitest';
import { MediaController } from '../../src/services/media/media-controller';

class FakeTrack extends EventTarget {
  enabled = true;
  stopped = false;
  constructor(
    readonly kind: 'audio' | 'video',
    readonly deviceId: string,
  ) {
    super();
  }
  stop() {
    this.stopped = true;
  }
  getSettings() {
    return { deviceId: this.deviceId };
  }
  /** Simulate the device being unplugged. */
  unplug() {
    this.dispatchEvent(new Event('ended'));
  }
}

class FakeStream {
  constructor(private readonly tracks: FakeTrack[] = []) {}
  getVideoTracks() {
    return this.tracks.filter((t) => t.kind === 'video');
  }
  getAudioTracks() {
    return this.tracks.filter((t) => t.kind === 'audio');
  }
  getTracks() {
    return this.tracks;
  }
}

class FakeSender {
  track: FakeTrack | null = null;
  replaceTrack = vi.fn(async (t: FakeTrack | null) => {
    this.track = t;
  });
}

function setup(opts: { deny?: string; permission?: PermissionState } = {}) {
  const created: FakeTrack[] = [];
  let n = 0;
  const getUserMedia = vi.fn(async (c: MediaStreamConstraints) => {
    if (opts.deny) throw Object.assign(new Error('denied'), { name: opts.deny });
    const kind = c.video ? 'video' : 'audio';
    const constraint = (c.video || c.audio) as MediaTrackConstraints;
    const id = (constraint.deviceId as { exact?: string } | undefined)?.exact ?? `${kind}-default-${n++}`;
    const t = new FakeTrack(kind, id);
    created.push(t);
    return new FakeStream([t]) as unknown as MediaStream;
  });
  const media = new MediaController({
    mediaDevices: {
      getUserMedia,
      enumerateDevices: async () => [],
      addEventListener: () => {},
      removeEventListener: () => {},
    } as never,
    permissions: { query: async () => ({ state: opts.permission ?? 'prompt' }) } as never,
    MediaStreamImpl: FakeStream as unknown as typeof MediaStream,
  });
  const audio = new FakeSender();
  const video = new FakeSender();
  return { media, created, getUserMedia, audio, video };
}

describe('MediaController', () => {
  it('starts with devices off and never needs them to connect', async () => {
    const { media, audio, video } = setup();
    await media.attachSenders({ audio: audio as never, video: video as never });
    expect(media.snapshot.camera).toBe('off');
    expect(media.snapshot.mic).toBe('off');
    expect(audio.track).toBeNull();
    expect(video.track).toBeNull();
  });

  it('camera on attaches a track via replaceTrack; off detaches and releases it', async () => {
    const { media, created, video } = setup();
    await media.attachSenders({ audio: null, video: video as never });
    await media.enableCamera();
    expect(media.snapshot.camera).toBe('on');
    expect(video.track).toBe(created[0]);
    expect(media.snapshot.localStream).not.toBeNull();

    await media.disableCamera();
    expect(media.snapshot.camera).toBe('off');
    expect(video.replaceTrack).toHaveBeenLastCalledWith(null);
    expect(created[0]!.stopped).toBe(true); // device released
    expect(media.snapshot.localStream).toBeNull();

    await media.enableCamera(); // re-acquire, same sender
    expect(video.track).toBe(created[1]);
    expect(video.replaceTrack).toHaveBeenCalledTimes(4); // attach(null), on, off, on
  });

  it('mute keeps the device (track.enabled) while off releases it', async () => {
    const { media, created, audio } = setup();
    await media.attachSenders({ audio: audio as never, video: null });
    await media.enableMic();
    const track = created[0]!;
    media.setMicMuted(true);
    expect(media.snapshot.mic).toBe('muted');
    expect(track.enabled).toBe(false);
    expect(track.stopped).toBe(false);
    expect(audio.track).toBe(track);

    media.setMicMuted(false);
    expect(media.snapshot.mic).toBe('on');
    expect(track.enabled).toBe(true);

    await media.disableMic();
    expect(media.snapshot.mic).toBe('off');
    expect(track.stopped).toBe(true);
    expect(audio.track).toBeNull();
  });

  it('pushes existing tracks into a new peer connection (reconnect) without re-prompting', async () => {
    const { media, getUserMedia } = setup();
    await media.enableCamera();
    const next = new FakeSender();
    await media.attachSenders({ audio: null, video: next as never });
    expect(next.track).not.toBeNull();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('switches camera device and stops the previous track', async () => {
    const { media, created, video } = setup();
    await media.attachSenders({ audio: null, video: video as never });
    await media.enableCamera();
    await media.switchCamera('cam-2');
    expect(created[0]!.stopped).toBe(true);
    expect(video.track?.deviceId).toBe('cam-2');
    expect(media.snapshot.cameraDeviceId).toBe('cam-2');
  });

  it('keeps mute state when switching microphones', async () => {
    const { media, created } = setup();
    await media.enableMic();
    media.setMicMuted(true);
    await media.switchMic('mic-2');
    expect(media.snapshot.mic).toBe('muted');
    expect(created[1]!.enabled).toBe(false);
  });

  it('turns the camera back on automatically when it stops but permission is still granted', async () => {
    const { media, created, video } = setup({ permission: 'granted' });
    await media.attachSenders({ audio: null, video: video as never });
    await media.enableCamera();
    created[0]!.unplug(); // driver hiccup / device reset
    await vi.waitFor(() => expect(media.snapshot.camera).toBe('on'));
    expect(video.track).toBe(created[1]);
    expect(media.snapshot.error).toBeNull();
  });

  it('explains an expired temporary permission instead of calling it a disconnect', async () => {
    const { media, created, video } = setup({ permission: 'prompt' });
    await media.attachSenders({ audio: null, video: video as never });
    await media.enableCamera();
    created[0]!.unplug(); // browser revoked "Allow this time" / Brave "until I close this site"
    await vi.waitFor(() => expect(media.snapshot.error?.code).toBe('permission-expired'));
    expect(media.snapshot.camera).toBe('off');
    expect(video.replaceTrack).toHaveBeenLastCalledWith(null);
  });

  it('maps permission errors: prompt-needed vs blocked', async () => {
    const a = setup({ deny: 'NotAllowedError', permission: 'prompt' });
    await a.media.enableCamera();
    expect(a.media.snapshot.error?.code).toBe('permission-required');
    expect(a.media.snapshot.camera).toBe('off');

    const b = setup({ deny: 'NotAllowedError', permission: 'denied' });
    await b.media.enableMic();
    expect(b.media.snapshot.error?.code).toBe('permission-denied');
  });

  it('maps missing and busy devices', async () => {
    const a = setup({ deny: 'NotFoundError' });
    await a.media.enableCamera();
    expect(a.media.snapshot.error?.code).toBe('not-found');
    const b = setup({ deny: 'NotReadableError' });
    await b.media.enableMic();
    expect(b.media.snapshot.error?.code).toBe('in-use');
  });

  it('discards a track that arrives after the user turned the camera off again', async () => {
    const { media, created } = setup();
    const pending = media.enableCamera();
    await media.disableCamera();
    await pending;
    expect(media.snapshot.camera).toBe('off');
    expect(created[0]!.stopped).toBe(true);
  });
});
