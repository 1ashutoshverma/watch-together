import { shortId } from '../../../shared/ids';
import {
  PROTOCOL_VERSION,
  SeenIds,
  decodePeerMessage,
  encodePeerMessage,
  type AnyPeerMessage,
  type PeerMessageType,
  type PeerPayload,
} from './protocol';

export type ChannelState = 'none' | 'connecting' | 'open' | 'closed';

export interface PeerChannelEvents {
  message: (message: AnyPeerMessage) => void;
  state: (state: ChannelState) => void;
  invalid: (error: string) => void;
}

/**
 * Typed wrapper around the RTCDataChannel: validation, size limits, duplicate
 * suppression, and a small outbox so messages sent during a reconnect are delivered
 * once a new channel opens.
 */
export class PeerChannel {
  private channel: RTCDataChannel | null = null;
  /** Fallback transport (through the signaling server) used when the data channel is not open. */
  private fallback: ((text: string) => boolean) | null = null;
  private state: ChannelState = 'none';
  private readonly seen = new SeenIds(2000);
  private readonly outbox: string[] = [];
  private readonly handlers: { [K in keyof PeerChannelEvents]: Set<PeerChannelEvents[K]> } = {
    message: new Set(),
    state: new Set(),
    invalid: new Set(),
  };

  constructor(
    private readonly now: () => number = Date.now,
    private readonly maxOutbox = 200,
  ) {}

  get currentState(): ChannelState {
    return this.state;
  }

  on<K extends keyof PeerChannelEvents>(event: K, handler: PeerChannelEvents[K]): () => void {
    this.handlers[event].add(handler);
    return () => this.handlers[event].delete(handler);
  }

  attach(channel: RTCDataChannel): void {
    this.detach();
    this.channel = channel;
    channel.binaryType = 'arraybuffer';
    channel.onopen = () => {
      this.setState('open');
      this.flush();
    };
    channel.onclose = () => {
      if (this.channel === channel) this.setState('closed');
    };
    channel.onerror = () => {
      /* followed by close */
    };
    channel.onmessage = (ev) => this.receive(ev.data);
    this.setState(channel.readyState === 'open' ? 'open' : 'connecting');
    if (channel.readyState === 'open') this.flush();
  }

  /** Sets or clears the fallback transport. Queued messages are flushed through it. */
  setFallback(send: ((text: string) => boolean) | null): void {
    this.fallback = send;
    if (send && this.channel?.readyState !== 'open') this.flush();
  }

  get usingFallback(): boolean {
    return this.channel?.readyState !== 'open' && this.fallback !== null;
  }

  detach(): void {
    const c = this.channel;
    if (!c) return;
    c.onopen = c.onclose = c.onerror = c.onmessage = null;
    this.channel = null;
    this.setState('closed');
  }

  /**
   * Sends a message. When `queue` is true and the channel is not open, the message is kept
   * and delivered when a channel opens (used for chat). Returns the message id.
   */
  send<T extends PeerMessageType>(type: T, payload: PeerPayload<T>, opts: { queue?: boolean; id?: string } = {}): string {
    const message = { v: PROTOCOL_VERSION, id: opts.id ?? shortId(), type, ts: this.now(), payload } as AnyPeerMessage;
    const text = encodePeerMessage(message);
    if (this.channel?.readyState === 'open') {
      try {
        this.channel.send(text);
        return message.id;
      } catch {
        /* fall through */
      }
    }
    if (this.fallback?.(text)) return message.id;
    if (opts.queue) {
      this.outbox.push(text);
      if (this.outbox.length > this.maxOutbox) this.outbox.shift();
    }
    return message.id;
  }

  private flush(): void {
    while (this.outbox.length) {
      if (this.channel?.readyState === 'open') this.channel.send(this.outbox[0]!);
      else if (!this.fallback?.(this.outbox[0]!)) return;
      this.outbox.shift();
    }
  }

  /** Exposed for tests. */
  receive(data: unknown): void {
    const decoded = decodePeerMessage(data);
    if (!decoded.ok) {
      for (const h of this.handlers.invalid) h(decoded.error);
      return;
    }
    if (!this.seen.add(decoded.message.id)) return; // duplicate
    for (const h of this.handlers.message) h(decoded.message);
  }

  private setState(state: ChannelState): void {
    if (this.state === state) return;
    this.state = state;
    for (const h of this.handlers.state) h(state);
  }
}
