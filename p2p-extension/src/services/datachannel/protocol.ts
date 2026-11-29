/**
 * Peer-to-peer application protocol carried over the RTCDataChannel.
 * Chat, playback sync and participant state never touch the signaling server.
 */
import { z } from 'zod';
import { LIMITS } from '../../../shared/limits';
import { displayNameSchema } from '../../../shared/signaling';
import { playbackSnapshotSchema } from '../../types/playback';

export const PROTOCOL_VERSION = 1;

const id = z.string().min(1).max(64);

export const cameraStateSchema = z.enum(['on', 'off']);
export const micStateSchema = z.enum(['on', 'muted', 'off']);
export const controlModeSchema = z.enum(['host', 'shared']);
export type ControlMode = z.infer<typeof controlModeSchema>;

const payloads = {
  CHAT_MESSAGE: z.object({ text: z.string().trim().min(1).max(LIMITS.MAX_CHAT_LENGTH) }),
  CHAT_ACK: z.object({ messageId: id }),
  PLAY: z.object({ snapshot: playbackSnapshotSchema }),
  PAUSE: z.object({ snapshot: playbackSnapshotSchema }),
  SEEK: z.object({ snapshot: playbackSnapshotSchema }),
  RATE: z.object({ snapshot: playbackSnapshotSchema }),
  VIDEO_CHANGED: z.object({ snapshot: playbackSnapshotSchema }),
  PLAYBACK_STATE: z.object({ snapshot: playbackSnapshotSchema.nullable(), authoritative: z.boolean() }),
  SYNC_REQUEST: z.object({}),
  PARTICIPANT_STATUS: z.object({
    displayName: displayNameSchema,
    camera: cameraStateSchema,
    mic: micStateSchema,
    /** Whether this participant has a YouTube tab attached to the party. */
    playerAttached: z.boolean(),
  }),
  HOST_CHANGED: z.object({ hostId: id }),
  CONTROL_MODE: z.object({ mode: controlModeSchema }),
  HEARTBEAT: z.object({ t0: z.number().finite() }),
  HEARTBEAT_ACK: z.object({ t0: z.number().finite(), t1: z.number().finite() }),
  BYE: z.object({}),
} as const;

export type PeerMessageType = keyof typeof payloads;
export type PeerPayload<T extends PeerMessageType> = z.infer<(typeof payloads)[T]>;

export interface PeerEnvelope<T extends PeerMessageType = PeerMessageType> {
  v: typeof PROTOCOL_VERSION;
  id: string;
  type: T;
  /** Sender wall clock, ms. */
  ts: number;
  payload: PeerPayload<T>;
}

export type AnyPeerMessage = { [K in PeerMessageType]: PeerEnvelope<K> }[PeerMessageType];

const envelopeSchema = z.object({
  v: z.literal(PROTOCOL_VERSION),
  id,
  type: z.enum(Object.keys(payloads) as [PeerMessageType, ...PeerMessageType[]]),
  ts: z.number().finite(),
  payload: z.unknown(),
});

export type DecodeResult = { ok: true; message: AnyPeerMessage } | { ok: false; error: string };

export function encodePeerMessage(message: AnyPeerMessage): string {
  const text = JSON.stringify(message);
  if (new TextEncoder().encode(text).byteLength > LIMITS.MAX_DATA_MESSAGE_BYTES) {
    throw new Error('MESSAGE_TOO_LARGE');
  }
  return text;
}

export function decodePeerMessage(raw: unknown): DecodeResult {
  if (typeof raw !== 'string') return { ok: false, error: 'Binary messages are not supported' };
  if (raw.length > LIMITS.MAX_DATA_MESSAGE_BYTES) return { ok: false, error: 'Message too large' };
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'Invalid JSON' };
  }
  const env = envelopeSchema.safeParse(data);
  if (!env.success) return { ok: false, error: 'Invalid envelope' };
  const payload = payloads[env.data.type].safeParse(env.data.payload);
  if (!payload.success) return { ok: false, error: `Invalid ${env.data.type} payload` };
  return { ok: true, message: { ...env.data, payload: payload.data } as AnyPeerMessage };
}

/** Bounded set of recently seen message IDs (duplicate event prevention). */
export class SeenIds {
  private readonly order: string[] = [];
  private readonly set = new Set<string>();

  constructor(private readonly capacity = 1000) {}

  /** Returns true if the id was new (and records it). */
  add(messageId: string): boolean {
    if (this.set.has(messageId)) return false;
    this.set.add(messageId);
    this.order.push(messageId);
    if (this.order.length > this.capacity) this.set.delete(this.order.shift()!);
    return true;
  }
}
