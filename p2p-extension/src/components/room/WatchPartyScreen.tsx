import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type KeyboardEvent } from 'react';
import { loadCallHeight, saveCallHeight } from '../../services/extension/storage';
import type { RoomSnapshot } from '../../services/room/room-session';
import type { RemoteSession } from '../../services/offscreen/remote-session';
import type { MediaError } from '../../services/media/media-controller';
import { VideoTile } from '../video/VideoTile';
import { MediaControls } from '../controls/MediaControls';
import { ChatPanel } from '../chat/ChatPanel';
import { SyncStrip } from './SyncStrip';
import { Logo } from './HomeScreen';
import { Icon } from '../ui/Icon';
import { Avatar } from '../ui/primitives';

interface Props {
  snap: RoomSnapshot;
  session: RemoteSession;
  onSettings: () => void;
  onRequestPermission: (device: 'camera' | 'mic') => void;
}

export function WatchPartyScreen({ snap, session, onSettings, onRequestPermission }: Props) {
  const [collapsed, setCollapsed] = useState(false);
  const callHeight = useCallHeight();
  const { media, peer } = snap;
  const peerReconnecting =
    Boolean(peer) && (snap.peerConnection === 'disconnected' || (peer && !peer.signalingConnected && snap.peerConnection !== 'connected'));

  // Inline two-step confirmation (a blocking confirm() dialog would freeze the panel).
  const [confirmLeave, setConfirmLeave] = useState<string | null>(null);
  const leave = () =>
    setConfirmLeave(snap.role === 'host' ? 'End the watch party for both of you?' : 'Leave the watch party?');

  return (
    <div className="flex h-full flex-col">
      {/* The friend's audio plays in the offscreen document, so it continues with the panel closed. */}

      <header className="flex items-center justify-between px-4 pt-3 pb-2">
        <Logo />
        <div className="flex items-center gap-1">
          <ConnectionPill snap={snap} />
          <button
            onClick={() => session.reconnect()}
            className="rounded-lg p-2 text-muted hover:bg-white/5 hover:text-haze"
            aria-label="Reconnect"
            title="Reconnect"
          >
            <Icon name="sync" size={16} />
          </button>
          <button onClick={onSettings} className="rounded-lg p-2 text-muted hover:bg-white/5 hover:text-haze" aria-label="Settings">
            <Icon name="settings" size={17} />
          </button>
        </div>
      </header>

      {snap.phase === 'waiting' && (
        <WaitingBanner url={snap.inviteUrl} />
      )}

      <section className="px-4" aria-label="Video call">
        {collapsed ? (
          <div className="flex items-center gap-3 rounded-[var(--radius-tile)] bg-ink-800 px-3 py-2.5">
            {peer && <MiniPresence name={peer.name} mic={peer.mic} />}
            <MiniPresence name={snap.selfName} mic={media.mic === 'starting' ? 'off' : media.mic} self />
          </div>
        ) : (
          <div className="relative">
            {peer ? (
              // Side by side: no tile covers the other, both faces fully visible.
              <div className="grid grid-cols-2 gap-2">
                <VideoTile
                  name={peer.name}
                  stream={snap.remoteStream}
                  cameraOn={peer.camera === 'on'}
                  mic={peer.mic}
                  reconnecting={Boolean(peerReconnecting)}
                  notice={snap.link === 'server' ? 'Video call paused: no direct connection. Turn off VPN, then tap Reconnect.' : null}
                  height={callHeight.height}
                  aspect="aspect-[4/3]"
                />
                <VideoTile
                  name={snap.selfName}
                  stream={media.localStream}
                  cameraOn={media.camera === 'on'}
                  mic={media.mic}
                  self
                  height={callHeight.height}
                  aspect="aspect-[4/3]"
                />
              </div>
            ) : (
              <VideoTile
                name={snap.selfName}
                stream={media.localStream}
                cameraOn={media.camera === 'on'}
                mic={media.mic}
                self
                height={callHeight.height}
              />
            )}
          </div>
        )}

        <div className="mt-2">
          {confirmLeave ? (
            <div className="flex items-center gap-2 rounded-[var(--radius-control)] bg-rose/10 p-1.5 pl-3 text-sm">
              <span className="flex-1 text-rose">{confirmLeave}</span>
              <button onClick={() => setConfirmLeave(null)} className="rounded-lg px-3 py-1.5 text-muted hover:bg-white/5">
                Stay
              </button>
              <button
                onClick={() => void session.leave()}
                className="rounded-lg bg-rose px-3 py-1.5 font-semibold text-ink-950"
                autoFocus
              >
                Leave
              </button>
            </div>
          ) : (
            <MediaControls
              media={media}
              onToggleCamera={() => void session.toggleCamera()}
              onToggleMic={() => void session.toggleMic()}
              onMicOff={() => void session.turnMicOff()}
              onSwitchCamera={(id) => void session.media.switchCamera(id)}
              onSwitchMic={(id) => void session.media.switchMic(id)}
              onOpenDevices={() => void session.media.refreshDevices()}
              onLeave={leave}
            />
          )}
        </div>

        {media.error && (
          <MediaErrorBanner error={media.error} onDismiss={() => session.dismissError()} onRequestPermission={onRequestPermission} />
        )}

        <div className="mt-1.5 flex items-center justify-between">
          <span className="w-20" />
          {!collapsed ? (
            <ResizeHandle {...callHeight} />
          ) : (
            <span />
          )}
          <button
            onClick={() => setCollapsed((c) => !c)}
            className="flex w-20 items-center justify-end gap-1 py-1 text-xs text-muted hover:text-haze"
            aria-expanded={!collapsed}
          >
            {collapsed ? 'Show video' : 'Show less'}
            <Icon name="chevronDown" size={13} className={collapsed ? '' : 'rotate-180'} />
          </button>
        </div>
      </section>

      {snap.playback.suggestion && (
        <SyncSuggestion
          suggestion={snap.playback.suggestion}
          replacing={snap.playback.attachedTabId !== null}
          onSync={async () => {
            const result = await session.attachActiveTab();
            if (result === 'no-video') session.notify('No video found on that page yet. Start the video, then click Sync again.');
            else if (result === 'denied') session.notify('Website access was not allowed, so this site cannot be synced.', 'warn');
            else if (result === 'failed') session.notify('Reload that tab once, then click Sync again.', 'warn');
          }}
          onDismiss={() => session.dismissSuggestion()}
        />
      )}

      <div className="mt-1 mb-2">
        <SyncStrip
          snap={snap}
          onAttach={async () => {
            const result = await session.attachActiveTab();
            if (result === 'not-supported') session.notify('Open a website with a video in the current tab first.');
            else if (result === 'no-video') session.notify('No video found on that page yet. Start the video, then click Use current tab again.');
            else if (result === 'denied') session.notify('Access to that site was not allowed, so it cannot be synced.', 'warn');
            else if (result === 'failed') session.notify('Reload that tab once, then try again.', 'warn');
          }}
          onOpenYouTube={() => void session.openYouTube()}
          onResync={() => session.resync()}
          onToggleShared={(shared) => session.setSharedControls(shared)}
        />
      </div>

      <ChatPanel
        items={snap.chat}
        peerName={peer?.name ?? null}
        connected={snap.channel === 'open'}
        onSend={(t) => session.sendChat(t)}
        onAction={(a) => {
          if (a.type === 'open-video' && a.snapshot) session.openPeerVideo(a.snapshot);
          else if (a.type === 'resync') session.resync();
          else void session.openYouTube();
        }}
      />
    </div>
  );
}

function MiniPresence({ name, mic, self = false }: { name: string; mic: 'on' | 'muted' | 'off'; self?: boolean }) {
  return (
    <div className="flex min-w-0 items-center gap-2">
      <Avatar name={name} size={28} />
      <span className="truncate text-sm">{self ? 'You' : name}</span>
      {mic !== 'on' && <Icon name="micOff" size={13} className="shrink-0 text-rose" />}
    </div>
  );
}

function ConnectionPill({ snap }: { snap: RoomSnapshot }) {
  let text: string;
  let color: string;
  if (snap.phase === 'waiting') {
    text = 'Waiting';
    color = 'bg-amber';
  } else if (snap.phase === 'connected' && snap.link === 'server') {
    text = 'Chat & sync only';
    color = 'bg-amber';
  } else if (snap.phase === 'connected') {
    text = snap.route === 'relay' ? 'Connected via relay' : 'Connected';
    color = 'bg-mint';
  } else {
    text = 'Reconnecting';
    color = 'bg-amber animate-breathe';
  }
  return (
    <span className="flex items-center gap-1.5 rounded-full bg-ink-800 px-2.5 py-1 text-xs text-muted" title={routeTitle(snap)}>
      <span className={`h-1.5 w-1.5 rounded-full ${color}`} />
      {text}
    </span>
  );
}

function routeTitle(snap: RoomSnapshot): string {
  if (snap.link === 'server')
    return 'No direct connection (VPN or strict network). Chat and sync go through the server; the video call is paused. Click Reconnect to try again.';
  if (snap.route === 'direct') return 'Media flows directly between your browsers (peer-to-peer).';
  if (snap.route === 'relay') return 'Media flows through your TURN relay because a direct path was blocked.';
  return '';
}

function WaitingBanner({ url }: { url: string | null }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="mx-4 mb-2 flex items-center gap-2 rounded-[var(--radius-control)] bg-amber/10 px-3 py-2 text-xs text-amber">
      <span className="flex-1">Your friend left. Send the link again to continue.</span>
      {url && (
        <button
          onClick={async () => {
            await navigator.clipboard.writeText(url);
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
          className="font-semibold hover:underline"
        >
          {copied ? 'Copied' : 'Copy link'}
        </button>
      )}
    </div>
  );
}

function MediaErrorBanner({
  error,
  onDismiss,
  onRequestPermission,
}: {
  error: MediaError;
  onDismiss: () => void;
  onRequestPermission: (device: 'camera' | 'mic') => void;
}) {
  return (
    <div role="alert" className="mt-2 flex items-start gap-2 rounded-[var(--radius-control)] bg-rose/10 px-3 py-2.5 text-xs leading-relaxed text-rose">
      <Icon name="alert" size={15} className="mt-0.5 shrink-0" />
      <div className="flex-1">
        {error.message}
        {(error.code === 'permission-required' || error.code === 'permission-expired') && (
          <button onClick={() => onRequestPermission(error.device)} className="ml-1.5 font-semibold underline underline-offset-2">
            {error.code === 'permission-expired' ? 'Allow again' : 'Allow access'}
          </button>
        )}
      </div>
      <button onClick={onDismiss} aria-label="Dismiss" className="shrink-0 opacity-70 hover:opacity-100">
        <Icon name="x" size={14} />
      </button>
    </div>
  );
}

const MIN_CALL_HEIGHT = 120;

/** Remembered height of the video area. null = default 16:10 tile. */
function useCallHeight() {
  const [height, setHeight] = useState<number | null>(null);
  useEffect(() => {
    void loadCallHeight().then(setHeight);
  }, []);
  const clamp = (h: number) => Math.round(Math.min(Math.max(h, MIN_CALL_HEIGHT), window.innerHeight * 0.75));
  return {
    height,
    set: (h: number) => setHeight(clamp(h)),
    commit: (h: number | null) => void saveCallHeight(h === null ? null : clamp(h)),
    reset: () => {
      setHeight(null);
      void saveCallHeight(null);
    },
  };
}

/** Drag (or use arrow keys) to make the video area taller or shorter. Double-click resets. */
function ResizeHandle({
  height,
  set,
  commit,
  reset,
}: {
  height: number | null;
  set: (h: number) => void;
  commit: (h: number | null) => void;
  reset: () => void;
}) {
  const start = useRef<{ y: number; h: number } | null>(null);
  const current = useRef<number | null>(height);
  current.current = height;

  const measured = () => {
    const tile = document.querySelector('[aria-label="Video call"] .group') as HTMLElement | null;
    return tile?.getBoundingClientRect().height ?? 220;
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    start.current = { y: e.clientY, h: height ?? measured() };
  };
  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!start.current) return;
    set(start.current.h + (e.clientY - start.current.y));
  };
  const onPointerUp = () => {
    if (!start.current) return;
    start.current = null;
    commit(current.current);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    e.preventDefault();
    const next = (height ?? measured()) + (e.key === 'ArrowDown' ? 24 : -24);
    set(next);
    commit(next);
  };

  return (
    <div
      role="separator"
      aria-orientation="horizontal"
      aria-label="Resize video. Drag, or use the up and down arrow keys. Double-click to reset."
      tabIndex={0}
      title="Drag to resize the video. Double-click to reset."
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerUp}
      onDoubleClick={reset}
      onKeyDown={onKeyDown}
      className="group/handle flex h-5 w-16 cursor-row-resize touch-none items-center justify-center rounded-full"
    >
      <span className="h-1 w-10 rounded-full bg-ink-600 transition-colors group-hover/handle:bg-amber group-focus-visible/handle:bg-amber" />
    </div>
  );
}

function SyncSuggestion({
  suggestion,
  replacing,
  onSync,
  onDismiss,
}: {
  suggestion: { site: string; title: string | null; builtIn: boolean };
  replacing: boolean;
  onSync: () => void;
  onDismiss: () => void;
}) {
  return (
    <div role="status" className="mx-4 mb-2 animate-rise rounded-[var(--radius-control)] bg-amber/10 px-3 py-2.5">
      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <p className="text-sm text-amber">{replacing ? 'Sync this site?' : 'Sync this tab?'}</p>
          <p className="truncate text-xs text-haze/80" title={suggestion.title ?? undefined}>
            {suggestion.site}
            {suggestion.title ? `: ${suggestion.title}` : ''}
          </p>
        </div>
        <button onClick={onSync} className="shrink-0 rounded-lg bg-amber px-3 py-1.5 text-xs font-semibold text-ink-950">
          Sync
        </button>
        <button onClick={onDismiss} aria-label="Not this tab" className="shrink-0 rounded-lg p-1.5 text-muted hover:text-haze">
          <Icon name="x" size={14} />
        </button>
      </div>
    </div>
  );
}
