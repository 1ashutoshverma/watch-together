/**
 * Offscreen side of the side-panel view: serves any open side panel (zero, one or more) the room
 * snapshot, runs the methods it calls, and sends it the call video over a local loopback
 * RTCPeerConnection. Side panels come and go; the RoomSession stays.
 */
import type { RoomSession } from '../room/room-session';
import { LOOPBACK_SLOTS, VIEW_METHODS, VIEW_PORT_NAME, toWire, type HostToView, type ViewToHost } from './view-protocol';

interface View {
  port: chrome.runtime.Port;
  loop: RTCPeerConnection;
  senders: RTCRtpSender[];
  chain: Promise<void>;
  lastSnap: string;
}

export class ViewHost {
  private readonly views = new Set<View>();
  private queued = false;

  constructor(
    private readonly session: RoomSession,
    private readonly bindTab: (tabId: number) => void,
    private readonly RTC: typeof RTCPeerConnection = RTCPeerConnection,
  ) {
    chrome.runtime.onConnect.addListener((port) => this.accept(port));
    session.subscribe(() => this.schedule());
  }

  /** Takes a side panel's Port (also ones that connected while this document was starting). */
  accept(port: chrome.runtime.Port, queued: unknown[] = []): void {
    if (port.name !== VIEW_PORT_NAME) return;
    if (port.sender?.id !== chrome.runtime.id || !port.sender.url?.startsWith(chrome.runtime.getURL('/sidepanel.html'))) {
      port.disconnect();
      return;
    }
    this.add(port, queued);
  }

  private add(port: chrome.runtime.Port, queued: unknown[] = []): void {
    const loop = new this.RTC({ iceServers: [] });
    const senders = LOOPBACK_SLOTS.map(() => loop.addTransceiver('video', { direction: 'sendonly' }).sender);
    const view: View = { port, loop, senders, chain: Promise.resolve(), lastSnap: '' };
    this.views.add(view);

    port.onMessage.addListener((raw: unknown) => this.onMessage(view, raw as ViewToHost));
    port.onDisconnect.addListener(() => this.remove(view));
    for (const raw of queued) this.onMessage(view, raw as ViewToHost);
    loop.onicecandidate = (e) => {
      if (e.candidate) this.post(view, { type: 'ice', candidate: e.candidate.toJSON() });
    };
    void (async () => {
      try {
        await loop.setLocalDescription(await loop.createOffer());
        if (loop.localDescription) this.post(view, { type: 'sdp', description: { type: 'offer', sdp: loop.localDescription.sdp } });
      } catch {
        /* the panel closed */
      }
    })();
    this.flush(view);
  }

  private remove(view: View): void {
    this.views.delete(view);
    view.loop.close();
  }

  private post(view: View, message: HostToView): void {
    try {
      view.port.postMessage(message);
    } catch {
      this.remove(view);
    }
  }

  /** Snapshots change many times a second: batch them into one message per task. */
  private schedule(): void {
    if (this.queued) return;
    this.queued = true;
    queueMicrotask(() => {
      this.queued = false;
      for (const view of this.views) this.flush(view);
    });
  }

  private flush(view: View): void {
    const snap = this.session.getSnapshot();
    const wire = toWire(snap);
    const key = JSON.stringify(wire);
    if (key !== view.lastSnap) {
      view.lastSnap = key;
      this.post(view, { type: 'snap', snap: wire });
    }
    const tracks = [snap.remoteStream?.getVideoTracks()[0] ?? null, snap.media.localStream?.getVideoTracks()[0] ?? null];
    view.senders.forEach((sender, i) => {
      if (sender.track !== tracks[i]) void sender.replaceTrack(tracks[i] ?? null).catch(() => {});
    });
  }

  private onMessage(view: View, msg: ViewToHost): void {
    if (msg?.type === 'call') {
      void this.run(msg.method, Array.isArray(msg.args) ? msg.args : []).then(
        (value) => this.post(view, { type: 'result', id: msg.id, ok: true, value }),
        (err: unknown) => this.post(view, { type: 'result', id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) }),
      );
    } else if (msg?.type === 'sdp' || msg?.type === 'ice') {
      // In order: a candidate must not overtake the answer it belongs to.
      view.chain = view.chain.then(async () => {
        if (msg.type === 'ice') await view.loop.addIceCandidate(msg.candidate).catch(() => {});
        else if (msg.description.type === 'answer') await view.loop.setRemoteDescription(msg.description).catch(() => {});
      });
    }
  }

  private async run(method: string, args: unknown[]): Promise<unknown> {
    if (!(VIEW_METHODS as readonly string[]).includes(method)) throw new Error(`Not allowed: ${method}`);
    if (method === 'bindTab') {
      if (typeof args[0] === 'number') this.bindTab(args[0]);
      return undefined;
    }
    const target = method.startsWith('media.') ? this.session.media : this.session;
    const name = method.replace(/^media\./, '');
    const fn = (target as unknown as Record<string, ((...a: unknown[]) => unknown) | undefined>)[name];
    if (typeof fn !== 'function') throw new Error(`Not available: ${method}`);
    const value = await fn.apply(target, args);
    // Only plain data goes back over the Port.
    return value === undefined || typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number' ? value : undefined;
  }
}
