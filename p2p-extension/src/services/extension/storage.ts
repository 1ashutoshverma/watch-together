/**
 * chrome.storage wrappers.
 * - storage.local:   user preferences only (name, devices, ICE settings, sync tuning).
 * - storage.session: in-memory, cleared when the browser closes. Holds the pending
 *                    invitation and the active room's session token so a side panel
 *                    reload can resume the same party.
 */
import { z } from 'zod';
import { displayNameSchema, roleSchema, roomIdSchema, tokenSchema } from '../../../shared/signaling';
import { DEFAULT_STUN_URLS } from '../../config';
import { PENDING_INVITE_TTL_MS, pendingInviteSchema, type PendingInvite } from './messages';

const iceUrl = z.string().regex(/^(stun|stuns|turn|turns):[^\s]{1,250}$/);

export const preferencesSchema = z.object({
  displayName: z.string().max(32).default(''),
  stunUrls: z.array(iceUrl).max(8).default(DEFAULT_STUN_URLS),
  turn: z
    .object({ urls: z.array(iceUrl).min(1).max(8), username: z.string().max(256), credential: z.string().max(256) })
    .nullable()
    .default(null),
  forceRelay: z.boolean().default(false),
  joinWithCamera: z.boolean().default(false),
  joinWithMic: z.boolean().default(false),
  cameraDeviceId: z.string().max(256).nullable().default(null),
  micDeviceId: z.string().max(256).nullable().default(null),
  sharedControls: z.boolean().default(false),
  ignoreDriftBelowSec: z.number().min(0.05).max(2).default(0.3),
  seekDriftAboveSec: z.number().min(0.3).max(10).default(1.0),
});
export type Preferences = z.infer<typeof preferencesSchema>;

export const DEFAULT_PREFERENCES: Preferences = preferencesSchema.parse({});

const PREFS_KEY = 'preferences';
const SESSION_KEY = 'activeRoom';
const PENDING_KEY = 'pendingInvite';

export async function loadPreferences(): Promise<Preferences> {
  const raw = (await chrome.storage.local.get(PREFS_KEY))[PREFS_KEY];
  const parsed = preferencesSchema.safeParse(raw ?? {});
  return parsed.success ? parsed.data : DEFAULT_PREFERENCES;
}

export async function savePreferences(patch: Partial<Preferences>): Promise<Preferences> {
  const next = preferencesSchema.parse({ ...(await loadPreferences()), ...patch });
  await chrome.storage.local.set({ [PREFS_KEY]: next });
  return next;
}

export const activeRoomSchema = z.object({
  roomId: roomIdSchema,
  sessionToken: tokenSchema,
  role: roleSchema,
  displayName: displayNameSchema,
  inviteUrl: z.string().max(512).nullable(),
});
export type ActiveRoom = z.infer<typeof activeRoomSchema>;

export async function loadActiveRoom(): Promise<ActiveRoom | null> {
  const raw = (await chrome.storage.session.get(SESSION_KEY))[SESSION_KEY];
  const parsed = activeRoomSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export async function saveActiveRoom(room: ActiveRoom | null): Promise<void> {
  if (room) await chrome.storage.session.set({ [SESSION_KEY]: room });
  else await chrome.storage.session.remove(SESSION_KEY);
}

export async function savePendingInvite(invite: { roomId: string; token: string }): Promise<void> {
  await chrome.storage.session.set({ [PENDING_KEY]: { ...invite, receivedAt: Date.now() } });
}

/** Reads the pending invitation (if still fresh) without consuming it. */
export async function readPendingInvite(): Promise<PendingInvite | null> {
  const raw = (await chrome.storage.session.get(PENDING_KEY))[PENDING_KEY];
  const parsed = pendingInviteSchema.safeParse(raw);
  if (!parsed.success || Date.now() - parsed.data.receivedAt > PENDING_INVITE_TTL_MS) {
    if (raw) await chrome.storage.session.remove(PENDING_KEY);
    return null;
  }
  return parsed.data;
}

/** Called once a join actually starts. */
export async function clearPendingInvite(): Promise<void> {
  await chrome.storage.session.remove(PENDING_KEY);
}

export const PENDING_INVITE_STORAGE_KEY = PENDING_KEY;

export function buildIceServers(prefs: Preferences, fromServer: RTCIceServer[]): RTCIceServer[] {
  const servers: RTCIceServer[] = [];
  if (prefs.stunUrls.length) servers.push({ urls: prefs.stunUrls });
  if (prefs.turn) servers.push({ urls: prefs.turn.urls, username: prefs.turn.username, credential: prefs.turn.credential });
  servers.push(...fromServer);
  return servers;
}

/** Panel layout (local UI preference only). */
const UI_KEY = 'panelLayout';
export async function loadCallHeight(): Promise<number | null> {
  const raw = (await chrome.storage.local.get(UI_KEY))[UI_KEY] as { callHeight?: unknown } | undefined;
  const h = raw?.callHeight;
  return typeof h === 'number' && h >= 80 && h <= 2000 ? h : null;
}
export async function saveCallHeight(callHeight: number | null): Promise<void> {
  await chrome.storage.local.set({ [UI_KEY]: { callHeight } });
}

/** Chat of the active room, kept in session (in-memory) storage so a panel reload keeps it. */
const CHAT_KEY = 'activeChat';
export async function loadChat(roomId: string): Promise<unknown[] | null> {
  const raw = (await chrome.storage.session.get(CHAT_KEY))[CHAT_KEY] as { roomId?: string; items?: unknown } | undefined;
  return raw?.roomId === roomId && Array.isArray(raw.items) ? raw.items : null;
}
export async function saveChat(roomId: string | null, items: unknown[]): Promise<void> {
  if (!roomId) await chrome.storage.session.remove(CHAT_KEY);
  else await chrome.storage.session.set({ [CHAT_KEY]: { roomId, items: items.slice(-200) } });
}
