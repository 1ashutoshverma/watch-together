import type { RoomSnapshot } from '../../services/room/room-session';
import { formatTime } from '../../utils/format';
import { platformName } from '../../adapters/sites';
import { Icon } from '../ui/Icon';

interface Props {
  snap: RoomSnapshot;
  onAttach: () => void;
  onOpenYouTube: () => void;
  onResync: () => void;
  onToggleShared: (shared: boolean) => void;
}

/**
 * The "now playing" strip: one timeline with two playheads — yours (amber) and your
 * friend's (outline) — so drift is visible at a glance.
 */
export function SyncStrip({ snap, onAttach, onOpenYouTube, onResync, onToggleShared }: Props) {
  const { playback, peer, role } = snap;
  const local = playback.local;
  const remote = playback.peer;
  const peerName = peer?.name ?? 'Your friend';
  const isHost = role === 'host';

  if (playback.attachedTabId === null) {
    return (
      <div className="mx-4 rounded-[var(--radius-tile)] border border-dashed border-white/10 px-4 py-3.5">
        <p className="text-sm text-haze">Pick what to watch</p>
        <p className="mt-0.5 text-xs leading-relaxed text-muted">
          {isHost || playback.canControl
            ? 'Start a video on any website in this window. YouTube, Netflix, Hotstar, Prime Video, JioCinema, SonyLIV and ZEE5 connect automatically; for other sites click Use current tab.'
            : `Open the same site as ${peerName} in this window, or wait for their video to appear in the chat.`}
        </p>
        <div className="mt-3 flex gap-2">
          <button onClick={onAttach} className="rounded-lg bg-ink-700 px-3 py-1.5 text-xs font-medium hover:bg-ink-600">
            Use current tab
          </button>
          <button
            onClick={onOpenYouTube}
            className="rounded-lg bg-amber/15 px-3 py-1.5 text-xs font-semibold text-amber hover:bg-amber/25"
          >
            Open YouTube
          </button>
        </div>
      </div>
    );
  }

  const duration = local?.duration ?? remote?.duration ?? null;
  const pct = (t: number | undefined) =>
    duration && t !== undefined ? `${Math.min(100, Math.max(0, (t / duration) * 100))}%` : '0%';
  const sameVideo = local && remote && local.videoId === remote.videoId;
  const drift = playback.drift;

  let status: { text: string; tone: 'ok' | 'warn' | 'muted' };
  if (!local?.videoId) status = { text: 'Start a video to sync it', tone: 'muted' };
  else if (playback.diverged) status = { text: 'Different video — sync paused', tone: 'warn' };
  else if (local.ad) status = { text: 'Ad playing — will catch up after', tone: 'warn' };
  else if (remote?.ad) status = { text: `Ad playing for ${peerName}`, tone: 'warn' };
  else if (local.buffering) status = { text: 'Buffering…', tone: 'muted' };
  else if (snap.phase !== 'connected') status = { text: 'Waiting for connection', tone: 'muted' };
  else if (drift !== null && Math.abs(drift) > 0.3)
    status = isHost
      ? { text: `${peerName} is ${formatDrift(drift)} ${drift > 0 ? 'ahead' : 'behind'}`, tone: 'warn' }
      : { text: `Catching up, ${formatDrift(drift)} ${drift > 0 ? 'ahead' : 'behind'}`, tone: 'warn' };
  else status = { text: 'In sync', tone: 'ok' };

  const statusColor = status.tone === 'ok' ? 'text-mint' : status.tone === 'warn' ? 'text-amber' : 'text-muted';

  return (
    <div className="mx-4 rounded-[var(--radius-tile)] bg-ink-800 px-4 pt-3 pb-3.5">
      <div className="flex items-center gap-2">
        <Icon name={local?.paused === false ? 'play' : 'pause'} size={12} className="shrink-0 text-amber" />
        <p className="min-w-0 flex-1 truncate text-sm font-medium" title={local?.title ?? undefined}>
          {local?.title ?? (local ? platformName(local.platform, local.url) : 'Connected tab')}
        </p>
        <span className="shrink-0 text-xs text-muted tabular">
          {formatTime(local?.time ?? 0)}
          {duration ? ` / ${formatTime(duration)}` : ''}
        </span>
      </div>

      <div className="relative mt-3 h-4" aria-hidden="true">
        <div className="absolute top-1/2 h-[3px] w-full -translate-y-1/2 rounded-full bg-ink-600" />
        <div className="absolute top-1/2 h-[3px] -translate-y-1/2 rounded-full bg-amber/50" style={{ width: pct(local?.time) }} />
        {sameVideo && remote && (
          <span
            className="absolute top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-haze bg-ink-800 transition-[left] duration-500"
            style={{ left: pct(remote.time) }}
            title={`${peerName}: ${formatTime(remote.time)}`}
          />
        )}
        <span
          className="absolute top-1/2 h-3 w-3 -translate-x-1/2 -translate-y-1/2 rounded-full bg-amber shadow-[0_0_0_3px_rgba(244,183,64,0.2)] transition-[left] duration-500"
          style={{ left: pct(local?.time) }}
        />
      </div>

      <div className="mt-2 flex items-center justify-between gap-2 text-xs">
        <span className={`truncate ${statusColor}`}>{status.text}</span>
        {playback.diverged ? (
          <button onClick={onResync} className="shrink-0 font-semibold text-amber hover:underline">
            Back to {peerName}'s video
          </button>
        ) : isHost ? (
          <label className="flex shrink-0 cursor-pointer items-center gap-1.5 text-muted">
            <input
              type="checkbox"
              checked={playback.mode === 'shared'}
              onChange={(e) => onToggleShared(e.target.checked)}
              className="accent-amber"
            />
            Shared controls
          </label>
        ) : (
          <span className="shrink-0 text-muted">{playback.mode === 'shared' ? 'Shared controls' : `${peerName} controls`}</span>
        )}
      </div>
    </div>
  );
}

function formatDrift(seconds: number): string {
  const s = Math.abs(seconds);
  return s >= 60 ? formatTime(s) : `${s.toFixed(1)}s`;
}
