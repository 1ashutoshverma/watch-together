import { useEffect, useRef, useState } from 'react';
import { Avatar } from '../ui/primitives';
import { Icon } from '../ui/Icon';

export interface VideoTileProps {
  name: string;
  stream: MediaStream | null;
  cameraOn: boolean;
  mic: 'on' | 'muted' | 'off' | 'starting';
  self?: boolean;
  /** Remote participant temporarily unreachable. */
  reconnecting?: boolean;
  compact?: boolean;
  /** Fixed height in px (resizable call area). Defaults to a 16:10 tile. */
  height?: number | null;
  /** Overlay message (e.g. video call unavailable). */
  notice?: string | null;
  /** Tile shape when no fixed height is set (Tailwind aspect class). */
  aspect?: string;
}

/** One participant: live video when the camera is on, otherwise an avatar placeholder. */
export function VideoTile({
  name,
  stream,
  cameraOn,
  mic,
  self = false,
  reconnecting = false,
  compact = false,
  height = null,
  notice = null,
  aspect = 'aspect-[16/10]',
}: VideoTileProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const frameRef = useRef<HTMLDivElement>(null);
  const [pipSupported] = useState(() => typeof document !== 'undefined' && document.pictureInPictureEnabled);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.srcObject !== stream) video.srcObject = stream;
    if (stream && cameraOn) void video.play().catch(() => {});
  }, [stream, cameraOn]);

  const showVideo = Boolean(stream && cameraOn);
  const label = self ? `${name} (you)` : name;

  const fullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void frameRef.current?.requestFullscreen().catch(() => {});
  };

  const pip = async () => {
    const video = videoRef.current;
    if (!video) return;
    try {
      if (document.pictureInPictureElement) await document.exitPictureInPicture();
      else await video.requestPictureInPicture();
    } catch {
      /* not allowed right now */
    }
  };

  return (
    <div
      ref={frameRef}
      className={`group relative overflow-hidden bg-ink-800 ${compact ? 'aspect-[4/3] rounded-[10px] bg-ink-700' : `rounded-[var(--radius-tile)] ${height ? '' : aspect}`}`}
      style={!compact && height ? { height } : undefined}
      onDoubleClick={fullscreen}
    >
      <video
        ref={videoRef}
        className={`absolute inset-0 h-full w-full ${height && !compact ? 'object-contain bg-black' : 'object-cover'} transition-opacity duration-300 ${showVideo ? 'opacity-100' : 'opacity-0'} ${self ? '-scale-x-100' : ''}`}
        autoPlay
        playsInline
        muted /* audio is played by <RemoteAudio>; self preview is always muted */
      />

      {!showVideo && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5">
          <Avatar name={name} size={compact ? 30 : 60} />
          <span className={compact ? 'sr-only' : 'flex items-center gap-1.5 text-xs text-muted'}>
            {!compact && <Icon name="cameraOff" size={13} />}
            Camera off
          </span>
        </div>
      )}

      {notice && !reconnecting && (
        <div className="absolute inset-x-3 top-3 rounded-lg bg-ink-950/80 px-3 py-2 text-xs leading-snug text-amber backdrop-blur-sm">
          {notice}
        </div>
      )}

      {reconnecting && (
        <div className="absolute inset-0 grid place-items-center bg-ink-950/70 text-sm text-amber backdrop-blur-sm">
          Reconnecting…
        </div>
      )}

      <div
        className={`absolute inset-x-0 bottom-0 flex items-end justify-between bg-gradient-to-t from-black/60 to-transparent ${compact ? 'px-2 pt-3 pb-1' : 'px-3 pt-6 pb-2'}`}
      >
        <span className={`truncate font-medium text-white drop-shadow ${compact ? 'text-[11px]' : 'text-sm'}`}>
          {compact && self ? 'You' : label}
        </span>
        {!self && showVideo && (
          <span className="flex gap-1 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
            {pipSupported && (
              <button onClick={pip} className="rounded-md p-1 text-white/80 hover:bg-white/15 hover:text-white" aria-label="Picture in picture">
                <Icon name="pip" size={15} />
              </button>
            )}
            <button onClick={fullscreen} className="rounded-md p-1 text-white/80 hover:bg-white/15 hover:text-white" aria-label="Full screen">
              <Icon name="maximize" size={15} />
            </button>
          </span>
        )}
      </div>

      {(mic === 'muted' || mic === 'off') && (
        <span
          className={`absolute grid place-items-center rounded-full bg-black/55 text-rose ${compact ? 'top-1.5 right-1.5 h-5 w-5' : 'top-2.5 right-2.5 h-7 w-7'}`}
          title={mic === 'muted' ? 'Muted' : 'Microphone off'}
          aria-label={mic === 'muted' ? `${label} is muted` : `${label}'s microphone is off`}
        >
          <Icon name="micOff" size={compact ? 11 : 14} />
        </span>
      )}
    </div>
  );
}

/** Plays the remote participant's audio regardless of whether their video tile is visible. */
export function RemoteAudio({ stream }: { stream: MediaStream | null }) {
  const ref = useRef<HTMLAudioElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (el.srcObject !== stream) el.srcObject = stream;
    if (stream) void el.play().catch(() => {});
  }, [stream]);
  return <audio ref={ref} autoPlay />;
}
