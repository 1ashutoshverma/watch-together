import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { RemoteSession } from '../../services/offscreen/remote-session';
import {
  PENDING_INVITE_STORAGE_KEY,
  loadPreferences,
  savePreferences,
  clearPendingInvite,
  readPendingInvite,
  type Preferences,
} from '../../services/extension/storage';
import type { PendingInvite } from '../../services/extension/messages';
import { HomeScreen } from '../../components/room/HomeScreen';
import { InviteScreen, ConnectingScreen } from '../../components/room/InviteScreen';
import { WatchPartyScreen } from '../../components/room/WatchPartyScreen';
import { SettingsScreen } from '../../components/room/SettingsScreen';
import { EndedScreen, FailureScreen } from '../../components/room/StatusScreens';
import { Spinner, Toast } from '../../components/ui/primitives';
import type { RoomSnapshot } from '../../services/room/room-session';

export function App() {
  const [prefs, setPrefs] = useState<Preferences | null>(null);
  useEffect(() => {
    void loadPreferences().then(setPrefs);
  }, []);
  if (!prefs) {
    return (
      <div className="grid h-full place-items-center">
        <Spinner />
      </div>
    );
  }
  return <Connected prefs={prefs} onPrefs={setPrefs} />;
}

/**
 * The party runs in an offscreen document and keeps going when this panel is closed (closing the
 * panel is "minimise"); the panel is a view of it. Leave is the only way to end it.
 */
function Connected({ prefs, onPrefs }: { prefs: Preferences; onPrefs: (p: Preferences) => void }) {
  const [session] = useState(() => new RemoteSession(boundTabId()));
  useEffect(() => () => session.dispose(), [session]);
  const snap = useSyncExternalStore(session.subscribe, session.getSnapshot);
  useEffect(() => {
    if (snap) session.setPreferences(prefs);
  }, [session, prefs, Boolean(snap)]);
  if (!snap) {
    return (
      <div className="grid h-full place-items-center">
        <Spinner />
      </div>
    );
  }
  return <Panel session={session} snap={snap} prefs={prefs} onPrefs={onPrefs} />;
}

function boundTabId(): number | null {
  const raw = new URLSearchParams(window.location.search).get('tab');
  const id = raw ? Number(raw) : NaN;
  return Number.isInteger(id) && id >= 0 ? id : null;
}

function Panel({
  session,
  snap,
  prefs,
  onPrefs,
}: {
  session: RemoteSession;
  snap: RoomSnapshot;
  prefs: Preferences;
  onPrefs: (p: Preferences) => void;
}) {
  const [view, setView] = useState<'main' | 'settings'>('main');
  const [pending, setPending] = useState<PendingInvite | null>(null);
  const inRoomForTab = !['idle', 'ended', 'failed'].includes(snap.phase);
  const phaseRef = useRef(snap.phase);
  phaseRef.current = snap.phase;

  const handleInvite = useCallback(
    async (invite: PendingInvite | null) => {
      if (!invite) return;
      const idle = ['idle', 'ended', 'failed'].includes(phaseRef.current);
      if (!idle) return; // already in a party; the invitation is dropped
      const name = (await loadPreferences()).displayName.trim();
      if (name) {
        await clearPendingInvite();
        void session.join(invite.roomId, invite.token, name);
      } else {
        setPending(invite);
      }
      setView('main');
    },
    [session],
  );

  // Boot: pick up an invitation from the landing page (a running party continues by itself).
  useEffect(() => {
    void chrome.action.setBadgeText({ text: '' });
    void (async () => {
      await handleInvite(await readPendingInvite());
    })();
    const onChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'session' && changes[PENDING_INVITE_STORAGE_KEY]?.newValue) {
        void chrome.action.setBadgeText({ text: '' });
        void readPendingInvite().then(handleInvite);
      }
    };
    chrome.storage.onChanged.addListener(onChanged);
    return () => chrome.storage.onChanged.removeListener(onChanged);
  }, [session, handleInvite]);

  const rememberName = async (name: string) => {
    if (name !== prefs.displayName) onPrefs(await savePreferences({ displayName: name }));
  };

  // Side panels cannot show permission prompts: ask in a small pop-up window (no tab switch, so
  // the call and the video page stay where they are). Opened automatically when needed.
  const permissionWindow = useRef<{ id: number; device: 'camera' | 'mic'; granted: boolean } | null>(null);
  const requestPermission = useCallback((device: 'camera' | 'mic', retry = false) => {
    void chrome.windows
      .create({
        url: `${chrome.runtime.getURL('/permissions.html')}?device=${device}${retry ? '&retry=1' : ''}`,
        type: 'popup',
        width: 440,
        height: 560,
        focused: true,
      })
      .then((w) => {
        if (w?.id !== undefined) permissionWindow.current = { id: w.id, device, granted: false };
      });
  }, []);

  // When the permission window closes, check the browser really kept the permission. Temporary
  // grants ("Allow this time", Brave's default "until I close this site") vanish with the window
  // and would stop the camera mid-call — ask again straight away, explaining why.
  useEffect(() => {
    const onRemoved = (windowId: number) => {
      const pending = permissionWindow.current;
      if (!pending || pending.id !== windowId) return;
      permissionWindow.current = null;
      if (!pending.granted) return;
      setTimeout(() => {
        void session.media.queryPermission(pending.device).then((state) => {
          if (state === 'prompt' || state === 'denied') requestPermission(pending.device, true);
        });
      }, 800);
    };
    chrome.windows.onRemoved.addListener(onRemoved);
    return () => chrome.windows.onRemoved.removeListener(onRemoved);
  }, [session, requestPermission]);

  const mediaError = snap.media.error;
  useEffect(() => {
    if (mediaError?.code === 'permission-required') requestPermission(mediaError.device);
  }, [mediaError, requestPermission]);

  // The permission window reports back; turn on whatever the user was trying to enable.
  useEffect(() => {
    const onMessage = (message: unknown, sender: chrome.runtime.MessageSender) => {
      if (sender.id !== chrome.runtime.id || !sender.url?.includes('/permissions.html')) return;
      const m = message as { type?: string; device?: string };
      if (m?.type !== 'WP_MEDIA_PERMISSION') return;
      if (permissionWindow.current) permissionWindow.current.granted = true;
      session.dismissError();
      if (m.device === 'mic') void session.media.enableMic();
      else void session.media.enableCamera();
    };
    chrome.runtime.onMessage.addListener(onMessage);
    return () => chrome.runtime.onMessage.removeListener(onMessage);
  }, [session]);

  let screen: React.ReactNode;
  if (view === 'settings') {
    screen = (
      <SettingsScreen
        prefs={prefs}
        inRoom={snap.phase !== 'idle'}
        onBack={() => setView('main')}
        onSave={async (next) => {
          onPrefs(await savePreferences(next));
          setView('main');
        }}
      />
    );
  } else {
    switch (snap.phase) {
      case 'idle':
        screen = (
          <HomeScreen
            defaultName={prefs.displayName}
            pendingInvite={pending}
            onSettings={() => setView('settings')}
            onCreate={(name) => {
              void rememberName(name);
              void session.create(name);
            }}
            onJoin={(roomId, token, name) => {
              setPending(null);
              void clearPendingInvite();
              void rememberName(name);
              void session.join(roomId, token, name);
            }}
          />
        );
        break;
      case 'creating':
      case 'waiting':
        screen =
          snap.everConnected ? (
            <WatchPartyScreen snap={snap} session={session} onSettings={() => setView('settings')} onRequestPermission={requestPermission} />
          ) : (
            <InviteScreen snap={snap} onCancel={() => void session.leave().then(() => session.backToHome())} />
          );
        break;
      case 'joining':
      case 'connecting':
        screen = snap.everConnected ? (
          <WatchPartyScreen snap={snap} session={session} onSettings={() => setView('settings')} onRequestPermission={requestPermission} />
        ) : snap.role === 'host' && !snap.peer ? (
          <InviteScreen snap={snap} onCancel={() => void session.leave().then(() => session.backToHome())} />
        ) : (
          <ConnectingScreen snap={snap} onCancel={() => void session.leave().then(() => session.backToHome())} />
        );
        break;
      case 'connected':
        screen = (
          <WatchPartyScreen snap={snap} session={session} onSettings={() => setView('settings')} onRequestPermission={requestPermission} />
        );
        break;
      case 'failed':
        screen = (
          <FailureScreen
            error={snap.error ?? { code: 'UNKNOWN', title: 'Something went wrong', message: '', canRetry: false }}
            onRetry={() => session.retry()}
            onHome={() => session.backToHome()}
            onSettings={() => setView('settings')}
          />
        );
        break;
      case 'ended':
        screen = <EndedScreen reason={snap.endedReason ?? 'expired'} onHome={() => session.backToHome()} />;
        break;
    }
  }

  return (
    <div className="relative h-full overflow-y-auto">
      {screen}
      {snap.toast && (
        <div className="pointer-events-none fixed inset-x-3 top-3 z-50 flex justify-center">
          <Toast key={snap.toast.id} text={snap.toast.text} tone={snap.toast.tone} onDismiss={() => session.dismissToast()} />
        </div>
      )}
    </div>
  );
}
