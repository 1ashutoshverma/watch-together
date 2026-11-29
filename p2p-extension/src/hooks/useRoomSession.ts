import { useEffect, useState, useSyncExternalStore } from 'react';
import { RoomSession, type RoomSnapshot } from '../services/room/room-session';
import { MediaController } from '../services/media/media-controller';
import { PlayerBridge } from '../services/extension/player-bridge';
import { saveActiveRoom, type Preferences } from '../services/extension/storage';
import { SIGNALING_URL } from '../config';

/** Creates the side panel's single RoomSession and subscribes React to it. */
export function useRoomSession(prefs: Preferences): { session: RoomSession; snap: RoomSnapshot } {
  const [session] = useState(
    () =>
      new RoomSession({
        signalingUrl: SIGNALING_URL,
        prefs,
        media: new MediaController({ mediaDevices: navigator.mediaDevices, permissions: navigator.permissions }),
        // Bound to the tab the panel was opened on (?tab=<id>), so sync stays in that tab.
        player: new PlayerBridge(chrome, Date.now, boundTabId()),
        persist: (room) => saveActiveRoom(room),
      }),
  );
  useEffect(() => () => session.dispose(), [session]);
  useEffect(() => session.setPreferences(prefs), [session, prefs]);
  const snap = useSyncExternalStore(session.subscribe, session.getSnapshot);
  return { session, snap };
}

function boundTabId(): number | null {
  const raw = new URLSearchParams(window.location.search).get('tab');
  const id = raw ? Number(raw) : NaN;
  return Number.isInteger(id) && id >= 0 ? id : null;
}
