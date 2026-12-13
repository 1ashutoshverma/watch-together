import { useCallback, useEffect, useRef, useState } from 'react';
import { useRoomSession } from '../../hooks/useRoomSession';
import {
  PENDING_INVITE_STORAGE_KEY,
  loadActiveRoom,
  loadChat,
  saveChat,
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
import type { ChatItem } from '../../services/room/room-session';
import { OverlayHost } from '../../services/extension/overlay-host';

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
  return <Panel prefs={prefs} onPrefs={setPrefs} />;
}

function Panel({ prefs, onPrefs }: { prefs: Preferences; onPrefs: (p: Preferences) => void }) {
  const { session, snap } = useRoomSession(prefs);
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

  // Boot: resume an active party (panel reload) or pick up an invitation from the landing page.
  useEffect(() => {
    void chrome.action.setBadgeText({ text: '' });
    void (async () => {
      const active = await loadActiveRoom();
      if (active) {
        const chat = (await loadChat(active.roomId)) ?? [];
        void session.resume(active, chat as ChatItem[]);
        return;
      }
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

  // Tell the background which tab hosts the party, so the toolbar icon brings you back here
  // instead of opening a second panel in another tab.
  useEffect(() => {
    const tabId = new URLSearchParams(window.location.search).get('tab');
    if (!tabId) return;
    if (inRoomForTab) void chrome.storage.session.set({ partyTabId: Number(tabId) });
    else void chrome.storage.session.remove('partyTabId');
  }, [inRoomForTab]);

  // The slide-out drawer on the movie page (stays visible in full screen, unlike this panel).
  useEffect(() => {
    const raw = new URLSearchParams(window.location.search).get('tab');
    const tabId = raw ? Number(raw) : NaN;
    const host = new OverlayHost(session, Number.isInteger(tabId) && tabId >= 0 ? tabId : null);
    return () => host.dispose();
  }, [session]);

  // Keep chat across panel reloads (session storage is in memory and cleared with the browser).
  const roomId = snap.roomId;
  const chat = snap.chat;
  const inRoom = !['idle', 'ended', 'failed'].includes(snap.phase);
  useEffect(() => {
    const t = setTimeout(() => void saveChat(inRoom ? roomId : null, chat), 300);
    return () => clearTimeout(t);
  }, [roomId, chat, inRoom]);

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
