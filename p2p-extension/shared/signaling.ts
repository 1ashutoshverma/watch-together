/**
 * Signaling protocol between the extension and the Cloudflare Durable Object.
 *
 * The signaling service only ever sees: display names, SDP offers/answers and ICE
 * candidates. It never sees media, chat or playback data — those flow over WebRTC.
 */
import { z } from 'zod';
import { LIMITS } from './limits';
import { ROOM_ID_PATTERN, TOKEN_PATTERN } from './ids';

// ---------------------------------------------------------------------------
// Primitive validators
// ---------------------------------------------------------------------------

export const displayNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(LIMITS.MAX_DISPLAY_NAME_LENGTH)
  // No control characters.
  .refine((s) => !/[\u0000-\u001f\u007f]/.test(s), 'Invalid characters');

export const roomIdSchema = z.string().regex(ROOM_ID_PATTERN);
export const tokenSchema = z.string().regex(TOKEN_PATTERN);

const SDP_LINE = /^[a-z]=[^\r\n]*$/;

/** Structural SDP validation: v=0 first, every line is `<letter>=<value>`, bounded size. */
export function isWellFormedSdp(sdp: string): boolean {
  if (sdp.length === 0 || sdp.length > LIMITS.MAX_SDP_LENGTH) return false;
  if (!sdp.startsWith('v=0')) return false;
  const lines = sdp.split(/\r?\n/);
  let sawMedia = false;
  for (const line of lines) {
    if (line === '') continue;
    if (!SDP_LINE.test(line)) return false;
    if (line.startsWith('m=')) sawMedia = true;
  }
  return sawMedia;
}

export const sdpSchema = z.string().refine(isWellFormedSdp, 'Malformed SDP');

const CANDIDATE_PATTERN =
  /^candidate:[^\s]{1,32} \d{1,5} (?:udp|tcp|UDP|TCP) \d{1,10} [^\s]{1,255} \d{1,5} typ (?:host|srflx|prflx|relay)(?: [^\r\n]*)?$/;

/** Empty string = end-of-candidates marker. */
export function isWellFormedCandidate(candidate: string): boolean {
  if (candidate === '') return true;
  if (candidate.length > LIMITS.MAX_CANDIDATE_LENGTH) return false;
  return CANDIDATE_PATTERN.test(candidate);
}

export const iceCandidateSchema = z.object({
  candidate: z.string().refine(isWellFormedCandidate, 'Malformed ICE candidate'),
  sdpMid: z.string().max(64).nullable().optional(),
  sdpMLineIndex: z.number().int().min(0).max(63).nullable().optional(),
  usernameFragment: z.string().max(256).nullable().optional(),
});
export type IceCandidatePayload = z.infer<typeof iceCandidateSchema>;

export const iceServerSchema = z.object({
  urls: z.union([z.string().max(512), z.array(z.string().max(512)).max(16)]),
  username: z.string().max(512).optional(),
  credential: z.string().max(512).optional(),
});
export type IceServer = z.infer<typeof iceServerSchema>;

export const roleSchema = z.enum(['host', 'guest']);
export type Role = z.infer<typeof roleSchema>;

export const participantSchema = z.object({
  id: z.string().max(64),
  role: roleSchema,
  displayName: displayNameSchema,
  connected: z.boolean(),
});
export type Participant = z.infer<typeof participantSchema>;

// ---------------------------------------------------------------------------
// Client → server
// ---------------------------------------------------------------------------

export const clientMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('CREATE_ROOM'), displayName: displayNameSchema }),
  z
    .object({
      type: z.literal('JOIN_ROOM'),
      displayName: displayNameSchema,
      /** First-time join with the invitation token. */
      inviteToken: tokenSchema.optional(),
      /** Re-join (signaling reconnect / side panel reload) with the per-participant session token. */
      sessionToken: tokenSchema.optional(),
    })
    .refine((m) => Boolean(m.inviteToken) !== Boolean(m.sessionToken), {
      message: 'Exactly one of inviteToken or sessionToken is required',
    }),
  z.object({ type: z.literal('OFFER'), sdp: sdpSchema, reset: z.boolean().optional() }),
  z.object({ type: z.literal('ANSWER'), sdp: sdpSchema }),
  z.object({ type: z.literal('ICE_CANDIDATE'), candidate: iceCandidateSchema }),
  z.object({ type: z.literal('LEAVE_ROOM') }),
  z.object({ type: z.literal('PING'), ts: z.number().finite() }),
  /** Fallback when no direct connection is possible: a data-channel message forwarded, never stored. */
  z.object({ type: z.literal('RELAY'), data: z.string().min(1).max(LIMITS.MAX_DATA_MESSAGE_BYTES) }),
]);
export type ClientMessage = z.infer<typeof clientMessageSchema>;

// ---------------------------------------------------------------------------
// Server → client
// ---------------------------------------------------------------------------

export const errorCodeSchema = z.enum([
  'INVALID_MESSAGE',
  'MESSAGE_TOO_LARGE',
  'RATE_LIMITED',
  'ROOM_NOT_FOUND',
  'ROOM_FULL',
  'ROOM_ENDED',
  'INVALID_INVITE',
  'INVITE_EXPIRED',
  'INVALID_SESSION',
  'NOT_IN_ROOM',
  'ALREADY_IN_ROOM',
  'NO_PEER',
  'ORIGIN_NOT_ALLOWED',
  'INTERNAL',
]);
export type SignalingErrorCode = z.infer<typeof errorCodeSchema>;

export const endReasonSchema = z.enum(['host_left', 'host_timeout', 'expired', 'inactive']);
export type RoomEndReason = z.infer<typeof endReasonSchema>;

export const serverMessageSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('ROOM_CREATED'),
    roomId: roomIdSchema,
    inviteToken: tokenSchema,
    sessionToken: tokenSchema,
    self: participantSchema,
    expiresAt: z.number(),
    iceServers: z.array(iceServerSchema),
  }),
  z.object({
    type: z.literal('ROOM_JOINED'),
    roomId: roomIdSchema,
    sessionToken: tokenSchema,
    self: participantSchema,
    participants: z.array(participantSchema),
    expiresAt: z.number(),
    iceServers: z.array(iceServerSchema),
    resumed: z.boolean(),
  }),
  z.object({ type: z.literal('PARTICIPANT_JOINED'), participant: participantSchema, rejoined: z.boolean() }),
  z.object({
    type: z.literal('PARTICIPANT_LEFT'),
    participantId: z.string(),
    reason: z.enum(['left', 'timeout']),
  }),
  z.object({ type: z.literal('PARTICIPANT_PRESENCE'), participantId: z.string(), connected: z.boolean() }),
  z.object({ type: z.literal('OFFER'), from: z.string(), sdp: sdpSchema, reset: z.boolean() }),
  z.object({ type: z.literal('ANSWER'), from: z.string(), sdp: sdpSchema }),
  z.object({ type: z.literal('ICE_CANDIDATE'), from: z.string(), candidate: iceCandidateSchema }),
  z.object({ type: z.literal('ROOM_ENDED'), reason: endReasonSchema }),
  z.object({ type: z.literal('ERROR'), code: errorCodeSchema, message: z.string() }),
  z.object({ type: z.literal('PONG'), ts: z.number(), serverTime: z.number() }),
  z.object({ type: z.literal('RELAY'), from: z.string(), data: z.string().max(LIMITS.MAX_DATA_MESSAGE_BYTES) }),
]);
export type ServerMessage = z.infer<typeof serverMessageSchema>;

export type ServerMessageOf<T extends ServerMessage['type']> = Extract<ServerMessage, { type: T }>;

/** Response of `POST /api/rooms/:roomId/invite` used by the landing page. */
export const inviteStatusSchema = z.object({
  valid: z.boolean(),
  reason: z.enum(['ok', 'not_found', 'invalid', 'expired', 'ended', 'full']),
  hostName: z.string().optional(),
  expiresAt: z.number().optional(),
});
export type InviteStatus = z.infer<typeof inviteStatusSchema>;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

function byteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

export function parseClientMessage(raw: unknown): ParseResult<ClientMessage> {
  return parseJson(raw, clientMessageSchema);
}

export function parseServerMessage(raw: unknown): ParseResult<ServerMessage> {
  return parseJson(raw, serverMessageSchema);
}

function parseJson<T>(raw: unknown, schema: z.ZodType<T>): ParseResult<T> {
  if (typeof raw !== 'string') return { ok: false, error: 'Binary frames are not supported' };
  if (raw.length > LIMITS.MAX_SIGNAL_MESSAGE_BYTES || byteLength(raw) > LIMITS.MAX_SIGNAL_MESSAGE_BYTES) {
    return { ok: false, error: 'Message too large' };
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return { ok: false, error: 'Invalid JSON' };
  }
  const result = schema.safeParse(data);
  if (!result.success) return { ok: false, error: result.error.issues[0]?.message ?? 'Invalid message' };
  return { ok: true, value: result.data };
}

/** Builds the shareable invitation URL. The token lives in the fragment so it never hits server logs. */
export function buildInviteUrl(baseUrl: string, roomId: string, inviteToken: string): string {
  const base = baseUrl.replace(/\/+$/, '');
  return `${base}/join/${roomId}#token=${inviteToken}`;
}

/** Parses an invitation URL (accepts `#token=` and the legacy `?token=` form). */
export function parseInviteUrl(input: string): { roomId: string; token: string; origin: string } | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  const match = /^\/join\/([A-Za-z0-9]{16})\/?$/.exec(url.pathname);
  if (!match) return null;
  const fragment = new URLSearchParams(url.hash.replace(/^#/, ''));
  const token = fragment.get('token') ?? url.searchParams.get('token');
  if (!token || !TOKEN_PATTERN.test(token)) return null;
  return { roomId: match[1]!, token, origin: url.origin };
}
