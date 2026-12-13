import { useEffect, useRef, useState } from 'react';
import {
  OVERLAY_PORT_NAME,
  drawerVisibilitySchema,
  panelToOverlaySchema,
  type OverlayToPanel,
  type PanelToOverlay,
  type OverlayView,
} from '../../services/extension/overlay-protocol';
import { VideoTile } from '../../components/video/VideoTile';
import { ChatPanel } from '../../components/chat/ChatPanel';
import { Logo } from '../../components/room/HomeScreen';
import { Icon } from '../../components/ui/Icon';
import { Spinner } from '../../components/ui/primitives';

/**
 * The drawer's content (runs in an iframe on the movie page). Everything comes from the side panel,
 * which owns the call: room state over a runtime Port, call video over a local loopback connection.
 */
export function OverlayApp() {
  const { view, streams, send, linked } = usePanelLink();

  if (!view) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-8 text-center">
        {linked ? <Spinner /> : <Logo />}
        {!linked && (
          <p className="text-sm leading-relaxed text-muted">
            Open the Watch Party side panel (toolbar icon) to bring back your call and chat.
          </p>
        )}
      </div>
    );
  }

  const { peer, self } = view;
  return (
    <div className="flex h-full flex-col">
      <header className="flex items-center justify-between px-4 pt-3 pb-2">
        <Logo />
        <span className="flex items-center gap-1.5 rounded-full bg-ink-800 px-2.5 py-1 text-xs text-muted">
          <span className={`h-1.5 w-1.5 rounded-full ${view.connection.tone === 'ok' ? 'bg-mint' : 'bg-amber animate-breathe'}`} />
          {view.connection.text}
        </span>
      </header>

      <section className="px-4" aria-label="Video call">
        <div className="relative">
          {peer ? (
            <>
              <VideoTile
                name={peer.name}
                stream={streams.peer}
                cameraOn={peer.camera === 'on'}
                mic={peer.mic}
                reconnecting={peer.reconnecting}
                aspect="aspect-[4/3]"
              />
              <div className="absolute right-2 bottom-2 w-[32%] shadow-lg shadow-black/40">
                <VideoTile name={self.name} stream={streams.self} cameraOn={self.camera === 'on'} mic={self.mic} self compact />
              </div>
            </>
          ) : (
            <VideoTile name={self.name} stream={streams.self} cameraOn={self.camera === 'on'} mic={self.mic} self aspect="aspect-[4/3]" />
          )}
        </div>

        <div className="mt-2 flex gap-1.5" role="toolbar" aria-label="Call controls">
          <DeviceButton
            on={self.camera === 'on'}
            busy={self.camera === 'starting'}
            icon={self.camera === 'on' ? 'camera' : 'cameraOff'}
            label={self.camera === 'on' ? 'Turn camera off' : 'Turn camera on'}
            onClick={() => send({ type: 'toggle-camera' })}
          />
          <DeviceButton
            on={self.mic === 'on'}
            busy={self.mic === 'starting'}
            icon={self.mic === 'on' ? 'mic' : 'micOff'}
            label={self.mic === 'off' ? 'Turn microphone on' : self.mic === 'on' ? 'Mute' : 'Unmute'}
            caption={self.mic === 'muted' ? 'Muted' : undefined}
            onClick={() => send({ type: 'toggle-mic' })}
          />
        </div>
      </section>

      <div className="mt-3 flex min-h-0 flex-1 flex-col">
        <ChatPanel
          items={view.chat}
          peerName={peer?.name ?? null}
          connected={view.chatOpen}
          onSend={(text) => send({ type: 'chat', text })}
          onAction={(action) => send({ type: 'chat-action', action: { type: action.type, snapshot: action.snapshot } })}
        />
      </div>
    </div>
  );
}

function DeviceButton(p: {
  on: boolean;
  busy: boolean;
  icon: 'camera' | 'cameraOff' | 'mic' | 'micOff';
  label: string;
  caption?: string;
  onClick: () => void;
}) {
  return (
    <button
      onClick={p.onClick}
      disabled={p.busy}
      aria-label={p.label}
      title={p.label}
      aria-pressed={p.on}
      className={`flex h-11 flex-1 items-center justify-center gap-2 rounded-[var(--radius-control)] transition-colors disabled:opacity-60 ${
        p.on ? 'bg-ink-700 text-haze hover:bg-ink-600' : 'bg-ink-800 text-rose hover:bg-ink-700'
      }`}
    >
      <Icon name={p.icon} size={19} />
      {p.caption && <span className="text-xs">{p.caption}</span>}
    </button>
  );
}

interface Streams {
  peer: MediaStream | null;
  self: MediaStream | null;
}

/** Port to the side panel (reconnects if the panel reloads) plus the loopback video receiver. */
function usePanelLink() {
  const [view, setView] = useState<OverlayView | null>(null);
  const [streams, setStreams] = useState<Streams>({ peer: null, self: null });
  const [linked, setLinked] = useState(true);
  const portRef = useRef<chrome.runtime.Port | null>(null);
  const openRef = useRef(false);

  useEffect(() => {
    let disposed = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let pc: RTCPeerConnection | null = null;

    const post = (message: OverlayToPanel) => {
      try {
        portRef.current?.postMessage(message);
      } catch {
        /* reconnecting */
      }
    };

    const resetLoopback = () => {
      pc?.close();
      pc = null;
      setStreams({ peer: null, self: null });
    };

    const connect = () => {
      if (disposed) return;
      const port = chrome.runtime.connect({ name: OVERLAY_PORT_NAME });
      portRef.current = port;
      setLinked(true);
      post({ type: 'visible', open: openRef.current });

      // Handled one at a time: ICE candidates must not overtake the offer they belong to.
      let chain = Promise.resolve();
      port.onMessage.addListener((raw: unknown) => {
        const parsed = panelToOverlaySchema.safeParse(raw);
        if (!parsed.success) return;
        chain = chain.then(() => handle(parsed.data)).catch(() => {});
      });
      const handle = async (msg: PanelToOverlay) => {
        if (msg.type === 'view') {
          setView(msg.view);
        } else if (msg.type === 'sdp' && msg.description.type === 'offer') {
          // A new offer means a new loopback connection from the panel.
          resetLoopback();
          const conn = new RTCPeerConnection({ iceServers: [] });
          pc = conn;
          conn.ontrack = (e) => {
            const stream = new MediaStream([e.track]);
            const key = e.transceiver.mid === '0' ? 'peer' : 'self';
            setStreams((s) => ({ ...s, [key]: stream }));
          };
          conn.onicecandidate = (e) => {
            if (e.candidate && pc === conn) post({ type: 'ice', candidate: e.candidate.toJSON() as { candidate: string } });
          };
          try {
            await conn.setRemoteDescription(msg.description);
            const answer = await conn.createAnswer();
            await conn.setLocalDescription(answer);
            if (pc === conn && conn.localDescription) post({ type: 'sdp', description: { type: 'answer', sdp: conn.localDescription.sdp } });
          } catch {
            resetLoopback();
          }
        } else if (msg.type === 'ice') {
          await pc?.addIceCandidate(msg.candidate).catch(() => {});
        }
      };

      port.onDisconnect.addListener(() => {
        if (portRef.current === port) portRef.current = null;
        resetLoopback();
        setView(null);
        setLinked(false);
        retry = setTimeout(connect, 1500);
      });
    };

    // The page tells us when the drawer slides in or out; video only flows while it is open.
    const onWindowMessage = (e: MessageEvent) => {
      if (e.source !== window.parent) return;
      const parsed = drawerVisibilitySchema.safeParse(e.data);
      if (!parsed.success) return;
      openRef.current = parsed.data.wpDrawer === 'open';
      post({ type: 'visible', open: openRef.current });
    };
    window.addEventListener('message', onWindowMessage);

    connect();
    return () => {
      disposed = true;
      clearTimeout(retry);
      window.removeEventListener('message', onWindowMessage);
      resetLoopback();
      portRef.current?.disconnect();
    };
  }, []);

  const send = (message: OverlayToPanel) => {
    try {
      portRef.current?.postMessage(message);
    } catch {
      /* reconnecting */
    }
  };

  return { view, streams, send, linked };
}
