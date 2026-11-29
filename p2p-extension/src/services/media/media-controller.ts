/**
 * Local camera / microphone management.
 *
 *   Camera:     off ⇄ on            (off releases the device; on re-acquires it)
 *   Microphone: off → on ⇄ muted    (muted keeps the device and sends silence via
 *                                     track.enabled = false; off releases the device)
 *
 * Tracks are attached to the existing RTCRtpSenders with replaceTrack(), so toggling a
 * device never renegotiates or reconnects the call.
 */

export type CameraState = 'off' | 'starting' | 'on';
export type MicState = 'off' | 'starting' | 'on' | 'muted';

export type MediaErrorCode =
  | 'permission-required'
  /** The browser revoked a temporary grant ("Allow this time", Brave "until I close this site"). */
  | 'permission-expired'
  | 'permission-denied'
  | 'not-found'
  | 'in-use'
  | 'device-lost'
  | 'unsupported'
  | 'unknown';

export interface MediaError {
  device: 'camera' | 'mic';
  code: MediaErrorCode;
  message: string;
}

export interface MediaSnapshot {
  camera: CameraState;
  mic: MicState;
  cameraDeviceId: string | null;
  micDeviceId: string | null;
  cameras: MediaDeviceInfo[];
  mics: MediaDeviceInfo[];
  localStream: MediaStream | null;
  error: MediaError | null;
}

export interface Senders {
  audio: RTCRtpSender | null;
  video: RTCRtpSender | null;
}

export interface MediaControllerDeps {
  mediaDevices: Pick<MediaDevices, 'getUserMedia' | 'enumerateDevices' | 'addEventListener' | 'removeEventListener'>;
  permissions?: Pick<Permissions, 'query'>;
  MediaStreamImpl?: typeof MediaStream;
}

const VIDEO_CONSTRAINTS: MediaTrackConstraints = {
  width: { ideal: 640 },
  height: { ideal: 360 },
  frameRate: { ideal: 24, max: 30 },
};

const AUDIO_CONSTRAINTS: MediaTrackConstraints = {
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
};

export class MediaController {
  private state: MediaSnapshot;
  private videoTrack: MediaStreamTrack | null = null;
  private audioTrack: MediaStreamTrack | null = null;
  private senders: Senders = { audio: null, video: null };
  private readonly listeners = new Set<(s: MediaSnapshot) => void>();
  private readonly MS: typeof MediaStream;
  private readonly onDeviceChange = () => void this.refreshDevices();
  /** Incremented on every camera/mic operation so stale async results are discarded. */
  private cameraOp = 0;
  private micOp = 0;
  private readonly lastAutoRestart = { camera: 0, mic: 0 };

  constructor(private readonly deps: MediaControllerDeps) {
    this.MS = deps.MediaStreamImpl ?? MediaStream;
    this.state = {
      camera: 'off',
      mic: 'off',
      cameraDeviceId: null,
      micDeviceId: null,
      cameras: [],
      mics: [],
      localStream: null,
      error: null,
    };
    deps.mediaDevices.addEventListener?.('devicechange', this.onDeviceChange);
  }

  get snapshot(): MediaSnapshot {
    return this.state;
  }

  subscribe(listener: (s: MediaSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  setPreferredDevices(cameraDeviceId: string | null, micDeviceId: string | null): void {
    this.update({ cameraDeviceId, micDeviceId });
  }

  /** Attach to a (new) peer connection's senders and push current tracks into them. */
  async attachSenders(senders: Senders): Promise<void> {
    this.senders = senders;
    await Promise.all([
      this.replace(senders.audio, this.audioTrack),
      this.replace(senders.video, this.videoTrack),
    ]);
  }

  detachSenders(): void {
    this.senders = { audio: null, video: null };
  }

  // ---- camera ---------------------------------------------------------------

  async enableCamera(deviceId = this.state.cameraDeviceId): Promise<boolean> {
    const op = ++this.cameraOp;
    this.update({ camera: 'starting', error: null });
    try {
      const stream = await this.deps.mediaDevices.getUserMedia({
        video: { ...VIDEO_CONSTRAINTS, ...(deviceId ? { deviceId: { exact: deviceId } } : {}) },
      });
      const track = stream.getVideoTracks()[0];
      if (!track) throw Object.assign(new Error('No camera track'), { name: 'NotFoundError' });
      if (op !== this.cameraOp) {
        track.stop(); // superseded (e.g. user turned it off while the prompt was open)
        return false;
      }
      const previous = this.videoTrack;
      this.videoTrack = track;
      track.addEventListener('ended', () => this.onTrackEnded('camera', track));
      await this.replace(this.senders.video, track);
      previous?.stop();
      this.update({ camera: 'on', cameraDeviceId: track.getSettings().deviceId ?? deviceId ?? null });
      this.rebuildLocalStream();
      void this.refreshDevices();
      return true;
    } catch (err) {
      if (op !== this.cameraOp) return false;
      // Retry once without a stale device id (e.g. unplugged camera).
      if (deviceId && (err as Error).name === 'OverconstrainedError') return this.enableCamera(null);
      this.update({ camera: this.videoTrack ? 'on' : 'off', error: await this.mapError('camera', err) });
      return false;
    }
  }

  async disableCamera(): Promise<void> {
    this.cameraOp++;
    const track = this.videoTrack;
    this.videoTrack = null;
    await this.replace(this.senders.video, null);
    track?.stop(); // release the device (camera light turns off)
    this.update({ camera: 'off' });
    this.rebuildLocalStream();
  }

  async switchCamera(deviceId: string): Promise<boolean> {
    this.update({ cameraDeviceId: deviceId });
    if (this.state.camera === 'off') return true;
    return this.enableCamera(deviceId);
  }

  // ---- microphone -------------------------------------------------------------

  async enableMic(deviceId = this.state.micDeviceId): Promise<boolean> {
    const op = ++this.micOp;
    const previousState = this.state.mic;
    this.update({ mic: 'starting', error: null });
    try {
      const stream = await this.deps.mediaDevices.getUserMedia({
        audio: { ...AUDIO_CONSTRAINTS, ...(deviceId ? { deviceId: { exact: deviceId } } : {}) },
      });
      const track = stream.getAudioTracks()[0];
      if (!track) throw Object.assign(new Error('No microphone track'), { name: 'NotFoundError' });
      if (op !== this.micOp) {
        track.stop();
        return false;
      }
      const previous = this.audioTrack;
      this.audioTrack = track;
      track.enabled = true;
      track.addEventListener('ended', () => this.onTrackEnded('mic', track));
      await this.replace(this.senders.audio, track);
      previous?.stop();
      this.update({ mic: 'on', micDeviceId: track.getSettings().deviceId ?? deviceId ?? null });
      this.rebuildLocalStream();
      void this.refreshDevices();
      return true;
    } catch (err) {
      if (op !== this.micOp) return false;
      if (deviceId && (err as Error).name === 'OverconstrainedError') return this.enableMic(null);
      this.update({
        mic: this.audioTrack ? (previousState === 'muted' ? 'muted' : 'on') : 'off',
        error: await this.mapError('mic', err),
      });
      return false;
    }
  }

  /** Mute keeps the device open (instant unmute) and sends silence. */
  setMicMuted(muted: boolean): void {
    if (!this.audioTrack) return;
    this.audioTrack.enabled = !muted;
    this.update({ mic: muted ? 'muted' : 'on' });
  }

  async disableMic(): Promise<void> {
    this.micOp++;
    const track = this.audioTrack;
    this.audioTrack = null;
    await this.replace(this.senders.audio, null);
    track?.stop();
    this.update({ mic: 'off' });
    this.rebuildLocalStream();
  }

  async switchMic(deviceId: string): Promise<boolean> {
    this.update({ micDeviceId: deviceId });
    if (this.state.mic === 'off') return true;
    const wasMuted = this.state.mic === 'muted';
    const ok = await this.enableMic(deviceId);
    if (ok && wasMuted) this.setMicMuted(true);
    return ok;
  }

  // ---- misc -----------------------------------------------------------------

  clearError(): void {
    this.update({ error: null });
  }

  async refreshDevices(): Promise<void> {
    try {
      const devices = await this.deps.mediaDevices.enumerateDevices();
      this.update({
        cameras: devices.filter((d) => d.kind === 'videoinput' && d.deviceId),
        mics: devices.filter((d) => d.kind === 'audioinput' && d.deviceId),
      });
    } catch {
      /* ignore */
    }
  }

  /** Stops every track and releases all devices. */
  async dispose(): Promise<void> {
    this.deps.mediaDevices.removeEventListener?.('devicechange', this.onDeviceChange);
    this.cameraOp++;
    this.micOp++;
    this.videoTrack?.stop();
    this.audioTrack?.stop();
    this.videoTrack = null;
    this.audioTrack = null;
    this.senders = { audio: null, video: null };
    this.update({ camera: 'off', mic: 'off', localStream: null });
    this.listeners.clear();
  }

  // ---------------------------------------------------------------------------

  private async replace(sender: RTCRtpSender | null, track: MediaStreamTrack | null): Promise<void> {
    if (!sender) return;
    try {
      await sender.replaceTrack(track);
    } catch {
      // The sender belongs to a closed connection; the next attachSenders() fixes it.
    }
  }

  private onTrackEnded(device: 'camera' | 'mic', track: MediaStreamTrack): void {
    // Only react if this is still the active track.
    const active = device === 'camera' ? this.videoTrack : this.audioTrack;
    if (active !== track) return;
    if (device === 'camera') {
      this.videoTrack = null;
      void this.replace(this.senders.video, null);
      this.update({ camera: 'off' });
    } else {
      this.audioTrack = null;
      void this.replace(this.senders.audio, null);
      this.update({ mic: 'off' });
    }
    this.rebuildLocalStream();
    void this.refreshDevices();
    void this.recoverEndedTrack(device);
  }

  /**
   * Why did the track end? If the browser dropped a temporary permission, say so (the user must
   * allow it again, choosing "Forever"/"every visit"). Otherwise (driver hiccup, device reset,
   * unplug/replug) try to turn it back on automatically.
   */
  private async recoverEndedTrack(device: 'camera' | 'mic'): Promise<void> {
    const label = device === 'camera' ? 'camera' : 'microphone';
    const permission = await this.queryPermission(device);
    if (permission === 'prompt' || permission === 'denied') {
      this.update({
        error: {
          device,
          code: 'permission-expired',
          message: `The browser stopped your ${label} because its permission was only temporary. Allow it again and choose "Forever" (Brave) or "Allow on every visit" (Chrome).`,
        },
      });
      return;
    }
    const now = Date.now();
    if (now - this.lastAutoRestart[device] > 30_000) {
      this.lastAutoRestart[device] = now;
      const ok = device === 'camera' ? await this.enableCamera() : await this.enableMic();
      if (ok) return;
    }
    this.update({
      error: { device, code: 'device-lost', message: `Your ${label} stopped. Check that it is connected, then turn it on again.` },
    });
  }

  private rebuildLocalStream(): void {
    const tracks = [this.videoTrack, this.audioTrack].filter((t): t is MediaStreamTrack => Boolean(t));
    this.update({ localStream: tracks.length ? new this.MS(tracks) : null });
  }

  private async mapError(device: 'camera' | 'mic', err: unknown): Promise<MediaError> {
    const name = (err as { name?: string })?.name ?? '';
    const label = device === 'camera' ? 'camera' : 'microphone';
    if (name === 'NotAllowedError' || name === 'SecurityError') {
      // In a side panel Chrome cannot show the permission prompt; distinguish "never asked"
      // (we can open a tab to ask) from "blocked" (user must change site settings).
      const permission = await this.queryPermission(device);
      if (permission === 'denied') {
        return {
          device,
          code: 'permission-denied',
          message: `Access to your ${label} is blocked. Allow it in the extension's site settings and try again.`,
        };
      }
      return { device, code: 'permission-required', message: `Allow ${label} access to turn it on.` };
    }
    if (name === 'NotFoundError' || name === 'OverconstrainedError') {
      return { device, code: 'not-found', message: `No ${label} was found.` };
    }
    if (name === 'NotReadableError' || name === 'AbortError') {
      return { device, code: 'in-use', message: `Your ${label} is being used by another app.` };
    }
    if (name === 'TypeError') return { device, code: 'unsupported', message: `This browser cannot access a ${label}.` };
    return { device, code: 'unknown', message: `Could not start your ${label}.` };
  }

  async queryPermission(device: 'camera' | 'mic'): Promise<PermissionState | 'unknown'> {
    try {
      const status = await this.deps.permissions?.query({
        name: (device === 'camera' ? 'camera' : 'microphone') as PermissionName,
      });
      return status?.state ?? 'unknown';
    } catch {
      return 'unknown';
    }
  }

  private update(patch: Partial<MediaSnapshot>): void {
    this.state = { ...this.state, ...patch };
    for (const l of [...this.listeners]) l(this.state);
  }
}
