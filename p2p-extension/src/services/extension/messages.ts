/** Messages exchanged between extension contexts. All incoming messages are validated. */
import { z } from 'zod';
import { roomIdSchema, tokenSchema } from '../../../shared/signaling';
import { LIMITS } from '../../../shared/limits';
import { playbackSnapshotSchema } from '../../types/playback';

export const PLAYER_PORT_NAME = 'watch-party-player';

// ---- Invitation landing page → background (externally_connectable) ----------
export const externalMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('WP_PING') }),
  z.object({ type: z.literal('WP_JOIN'), roomId: roomIdSchema, token: tokenSchema }),
]);
export type ExternalMessage = z.infer<typeof externalMessageSchema>;

// ---- Content script → extension pages (runtime.sendMessage) ------------------
export const playerReadySchema = z.object({ type: z.literal('WP_PLAYER_READY') });

// ---- Content script → side panel (port) ---------------------------------------
const eventKind = z.enum(['play', 'pause', 'seek', 'ratechange', 'video', 'buffering', 'ad', 'state']);

export const playerToPanelSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), snapshot: playbackSnapshotSchema.nullable() }),
  z.object({ type: z.literal('state'), snapshot: playbackSnapshotSchema.nullable() }),
  z.object({
    type: z.literal('event'),
    event: z.object({ kind: eventKind, snapshot: playbackSnapshotSchema }),
  }),
  z.object({ type: z.literal('command-error'), code: z.enum(['PLAY_BLOCKED', 'NO_VIDEO', 'INVALID']) }),
]);
export type PlayerToPanel = z.infer<typeof playerToPanelSchema>;

// ---- Side panel → content script (port) ---------------------------------------
export const panelToPlayerSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('play') }),
  z.object({ type: z.literal('pause') }),
  z.object({ type: z.literal('seek'), time: z.number().finite().min(0).max(1e7) }),
  z.object({ type: z.literal('rate'), rate: z.number().finite().min(0.0625).max(16) }),
  z.object({ type: z.literal('navigate'), url: z.string().url().max(LIMITS.MAX_URL_LENGTH) }),
  z.object({ type: z.literal('get-state') }),
]);
export type PanelToPlayer = z.infer<typeof panelToPlayerSchema>;

/** Pending invitation handed over by the landing page; kept in chrome.storage.session. */
export const pendingInviteSchema = z.object({
  roomId: roomIdSchema,
  token: tokenSchema,
  receivedAt: z.number(),
});
export type PendingInvite = z.infer<typeof pendingInviteSchema>;

export const PENDING_INVITE_TTL_MS = 10 * 60 * 1000;
