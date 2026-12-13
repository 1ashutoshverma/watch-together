/**
 * Messages for the slide-out drawer shown over the movie page.
 *
 *  side panel ──tabs.sendMessage──▶ drawer content script   (show/hide the drawer, unread count)
 *  drawer content script ──runtime.sendMessage──▶ side panel (WP_DRAWER_HELLO after a page load)
 *  side panel ◀──runtime Port──▶ overlay.html (iframe inside the drawer): view state, actions, and
 *  the signalling of a local loopback RTCPeerConnection that carries the call video into the drawer.
 *
 * The call itself never leaves the side panel.
 */
import { z } from 'zod';
import { LIMITS } from '../../../shared/limits';
import { playbackSnapshotSchema } from '../../types/playback';

export const OVERLAY_PORT_NAME = 'watch-party-overlay';
export const DRAWER_SCRIPT = 'content-scripts/drawer.js';

// ---- Side panel ⇄ drawer content script ---------------------------------------
export const drawerHelloSchema = z.object({ type: z.literal('WP_DRAWER_HELLO') });

export const drawerStateSchema = z.object({
  type: z.literal('WP_DRAWER'),
  enabled: z.boolean(),
  /** Messages received from the friend so far; the drawer shows the ones it has not shown yet. */
  peerMessages: z.number().int().min(0),
});
export type DrawerState = z.infer<typeof drawerStateSchema>;

// ---- Drawer content script → overlay iframe (window.postMessage) ---------------
export const drawerVisibilitySchema = z.object({ wpDrawer: z.enum(['open', 'closed']) });

// ---- Side panel → overlay ------------------------------------------------------
const micState = z.enum(['on', 'muted', 'off', 'starting']);
const cameraState = z.enum(['on', 'off', 'starting']);

const chatItemSchema = z.union([
  z.object({
    kind: z.literal('message'),
    id: z.string(),
    from: z.enum(['self', 'peer']),
    name: z.string(),
    text: z.string(),
    ts: z.number(),
    status: z.enum(['sending', 'sent', 'delivered']),
  }),
  z.object({
    kind: z.literal('system'),
    id: z.string(),
    text: z.string(),
    ts: z.number(),
    tone: z.enum(['info', 'warn']),
    action: z
      .object({
        type: z.enum(['open-video', 'resync', 'open-youtube']),
        label: z.string(),
        snapshot: playbackSnapshotSchema.optional(),
      })
      .optional(),
  }),
]);

export const overlayViewSchema = z.object({
  self: z.object({ name: z.string(), mic: micState, camera: cameraState }),
  peer: z
    .object({
      name: z.string(),
      mic: micState,
      camera: cameraState,
      reconnecting: z.boolean(),
    })
    .nullable(),
  connection: z.object({ text: z.string(), tone: z.enum(['ok', 'warn']) }),
  chatOpen: z.boolean(),
  chat: z.array(chatItemSchema),
});
export type OverlayView = z.infer<typeof overlayViewSchema>;

const sdpSchema = z.object({ type: z.enum(['offer', 'answer']), sdp: z.string().max(200_000) });
const iceSchema = z.object({
  candidate: z.string().max(2_000),
  sdpMid: z.string().nullable().optional(),
  sdpMLineIndex: z.number().nullable().optional(),
});

export const panelToOverlaySchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('view'), view: overlayViewSchema }),
  z.object({ type: z.literal('sdp'), description: sdpSchema }),
  z.object({ type: z.literal('ice'), candidate: iceSchema }),
]);
export type PanelToOverlay = z.infer<typeof panelToOverlaySchema>;

// ---- Overlay → side panel ------------------------------------------------------
export const overlayToPanelSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('toggle-mic') }),
  z.object({ type: z.literal('toggle-camera') }),
  z.object({ type: z.literal('chat'), text: z.string().min(1).max(LIMITS.MAX_CHAT_LENGTH) }),
  z.object({
    type: z.literal('chat-action'),
    action: z.object({ type: z.enum(['open-video', 'resync', 'open-youtube']), snapshot: playbackSnapshotSchema.optional() }),
  }),
  /** The drawer was slid in or out: video is only sent while it is open. */
  z.object({ type: z.literal('visible'), open: z.boolean() }),
  z.object({ type: z.literal('sdp'), description: sdpSchema }),
  z.object({ type: z.literal('ice'), candidate: iceSchema }),
]);
export type OverlayToPanel = z.infer<typeof overlayToPanelSchema>;
