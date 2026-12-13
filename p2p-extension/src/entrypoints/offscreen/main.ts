/**
 * Offscreen document: the watch party itself (signaling, WebRTC call, chat, playback sync and the
 * friend's audio). It keeps running when the side panel is closed, so closing the panel is
 * "minimise", not "leave". The side panel is a view of this session (see ViewHost).
 */
import { installChromeShim } from '../../services/offscreen/chrome-shim';
import { ViewHost } from '../../services/offscreen/view-host';
import { VIEW_PORT_NAME } from '../../services/offscreen/view-protocol';
import { RoomSession, type ChatItem } from '../../services/room/room-session';
import { MediaController } from '../../services/media/media-controller';
import { PlayerBridge } from '../../services/extension/player-bridge';
import { loadActiveRoom, loadChat, loadPreferences, saveActiveRoom, saveChat } from '../../services/extension/storage';
import { SIGNALING_URL } from '../../config';

const PARTY_TAB_KEY = 'partyTabId';
const IDLE = new Set(['idle', 'ended', 'failed']);

installChromeShim();

// A side panel may connect while this document is still starting: hold its Port (and what it
// sends, such as the tab to sync) until the session is ready.
const early = new Map<chrome.runtime.Port, { queued: unknown[]; listener: (m: unknown) => void }>();
const holdEarly = (port: chrome.runtime.Port) => {
  if (port.name !== VIEW_PORT_NAME) return;
  const queued: unknown[] = [];
  const listener = (m: unknown) => void queued.push(m);
  port.onMessage.addListener(listener);
  early.set(port, { queued, listener });
  port.onDisconnect.addListener(() => early.delete(port));
};
chrome.runtime.onConnect.addListener(holdEarly);

void (async () => {
  const prefs = await loadPreferences();
  const stored = await chrome.storage.session.get(PARTY_TAB_KEY).catch(() => ({}) as Record<string, unknown>);
  const storedTab = typeof stored[PARTY_TAB_KEY] === 'number' ? (stored[PARTY_TAB_KEY] as number) : null;

  const player = new PlayerBridge(chrome, Date.now, storedTab);
  const session = new RoomSession({
    signalingUrl: SIGNALING_URL,
    prefs,
    media: new MediaController({ mediaDevices: navigator.mediaDevices, permissions: navigator.permissions }),
    player,
    persist: (room) => saveActiveRoom(room),
  });

  // A side panel opened on a tab binds sync to that tab, unless a party already runs elsewhere.
  const views = new ViewHost(session, (tabId) => {
    if (IDLE.has(session.getSnapshot().phase) || player.boundTabId === null) player.setHomeTab(tabId);
  });
  chrome.runtime.onConnect.removeListener(holdEarly);
  for (const [port, { queued, listener }] of early) {
    port.onMessage.removeListener(listener);
    views.accept(port, queued);
  }
  early.clear();

  // The friend's voice plays here, so it keeps playing with the side panel closed.
  const audio = new Audio();
  audio.autoplay = true;
  let audioStream: MediaStream | null = null;

  // Remember the party's tab (the toolbar icon brings you back to it) and the chat (survives a
  // restart of this document).
  let lastTab: number | null | undefined;
  let chatTimer: ReturnType<typeof setTimeout> | undefined;
  session.subscribe(() => {
    const snap = session.getSnapshot();
    if (snap.remoteStream !== audioStream) {
      audioStream = snap.remoteStream;
      audio.srcObject = audioStream;
      if (audioStream) void audio.play().catch(() => {});
    }
    const inRoom = !IDLE.has(snap.phase);
    const tab = inRoom ? player.boundTabId : null;
    if (tab !== lastTab) {
      lastTab = tab;
      if (tab !== null) void chrome.storage.session.set({ [PARTY_TAB_KEY]: tab }).catch(() => {});
      else void chrome.storage.session.remove(PARTY_TAB_KEY).catch(() => {});
    }
    clearTimeout(chatTimer);
    chatTimer = setTimeout(() => void saveChat(inRoom ? snap.roomId : null, snap.chat).catch(() => {}), 300);
  });

  // This document was restarted mid-party (extension update, crash): resume the same party.
  const active = await loadActiveRoom();
  if (active) {
    const chat = ((await loadChat(active.roomId)) ?? []) as ChatItem[];
    void session.resume(active, chat);
  }
})();
