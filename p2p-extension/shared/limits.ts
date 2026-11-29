/** Limits shared by the extension and the signaling Worker. */
export const LIMITS = {
  /** Max size of a single signaling WebSocket frame (bytes). */
  MAX_SIGNAL_MESSAGE_BYTES: 64 * 1024,
  /** Max SDP length (characters). Real offers are ~4–12 KB. */
  MAX_SDP_LENGTH: 32 * 1024,
  /** Max ICE candidate string length. */
  MAX_CANDIDATE_LENGTH: 1024,
  MAX_DISPLAY_NAME_LENGTH: 32,
  /** Max size of a single DataChannel message (bytes). */
  MAX_DATA_MESSAGE_BYTES: 16 * 1024,
  MAX_CHAT_LENGTH: 2000,
  MAX_URL_LENGTH: 2048,
} as const;

/** Default room policy. The Worker can override these via environment variables. */
export const ROOM_DEFAULTS = {
  maxParticipants: 2,
  inviteTtlMs: 6 * 60 * 60 * 1000,
  maxRoomLifetimeMs: 12 * 60 * 60 * 1000,
  /**
   * Time a disconnected participant has to come back before being removed (network lag, Wi-Fi
   * switch, closing and reopening the side panel). Clients keep retrying for slightly less.
   */
  reconnectGraceMs: 5 * 60_000,
  /** Room ends when no message (incl. heartbeats) arrives for this long. */
  idleTimeoutMs: 10 * 60 * 1000,
  /** A socket must send CREATE_ROOM / JOIN_ROOM within this window. */
  handshakeTimeoutMs: 10_000,
} as const;

/** WebSocket close codes used by the signaling server (4000–4999 are application-defined). */
export const CLOSE_CODES = {
  NORMAL: 1000,
  ROOM_ENDED: 4000,
  REPLACED: 4001,
  INVALID: 4002,
  HANDSHAKE_TIMEOUT: 4003,
  RATE_LIMITED: 4004,
  LEFT: 4005,
} as const;

/** Close codes after which the client must not auto-reconnect. */
export const FATAL_CLOSE_CODES: ReadonlySet<number> = new Set([
  CLOSE_CODES.ROOM_ENDED,
  CLOSE_CODES.REPLACED,
  CLOSE_CODES.INVALID,
  CLOSE_CODES.LEFT,
]);
