import { useEffect, useRef, useState } from 'react';
import type { MediaSnapshot } from '../../services/media/media-controller';
import { Icon } from '../ui/Icon';

interface Props {
  media: MediaSnapshot;
  onToggleCamera: () => void;
  onToggleMic: () => void;
  onMicOff: () => void;
  onSwitchCamera: (deviceId: string) => void;
  onSwitchMic: (deviceId: string) => void;
  onLeave: () => void;
  onOpenDevices: () => void;
}

/** Camera / mic / leave strip. Each device button has a chevron for picking a device. */
export function MediaControls(p: Props) {
  const { media } = p;
  const camOn = media.camera === 'on';
  const micLive = media.mic === 'on';
  const busyCam = media.camera === 'starting';
  const busyMic = media.mic === 'starting';

  return (
    <div className="flex items-stretch gap-1.5" role="toolbar" aria-label="Call controls">
      <SplitButton
        active={camOn}
        busy={busyCam}
        icon={camOn ? 'camera' : 'cameraOff'}
        label={camOn ? 'Turn camera off' : 'Turn camera on'}
        onClick={p.onToggleCamera}
        devices={media.cameras}
        selected={media.cameraDeviceId}
        onSelect={p.onSwitchCamera}
        onOpenDevices={p.onOpenDevices}
      />
      <SplitButton
        active={micLive}
        busy={busyMic}
        icon={micLive ? 'mic' : 'micOff'}
        label={media.mic === 'off' ? 'Turn microphone on' : micLive ? 'Mute' : 'Unmute'}
        onClick={p.onToggleMic}
        devices={media.mics}
        selected={media.micDeviceId}
        onSelect={p.onSwitchMic}
        onOpenDevices={p.onOpenDevices}
        extra={media.mic !== 'off' ? { label: 'Turn microphone off', onClick: p.onMicOff } : undefined}
        caption={media.mic === 'muted' ? 'Muted' : undefined}
      />
      <button
        onClick={p.onLeave}
        className="ml-auto grid w-12 place-items-center rounded-[var(--radius-control)] bg-rose/15 text-rose transition-colors hover:bg-rose hover:text-ink-950"
        aria-label="Leave watch party"
        title="Leave"
      >
        <Icon name="leave" size={19} />
      </button>
    </div>
  );
}

function SplitButton(props: {
  active: boolean;
  busy: boolean;
  icon: 'camera' | 'cameraOff' | 'mic' | 'micOff';
  label: string;
  caption?: string;
  onClick: () => void;
  devices: MediaDeviceInfo[];
  selected: string | null;
  onSelect: (id: string) => void;
  onOpenDevices: () => void;
  extra?: { label: string; onClick: () => void };
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (!ref.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);

  const tone = props.active ? 'bg-ink-700 text-haze hover:bg-ink-600' : 'bg-ink-800 text-rose hover:bg-ink-700';

  return (
    <div ref={ref} className="relative flex flex-1">
      <button
        onClick={props.onClick}
        disabled={props.busy}
        aria-label={props.label}
        title={props.label}
        aria-pressed={props.active}
        className={`flex h-11 flex-1 items-center justify-center gap-2 rounded-l-[var(--radius-control)] transition-colors disabled:opacity-60 ${tone}`}
      >
        <Icon name={props.icon} size={19} />
        {props.caption && <span className="text-xs">{props.caption}</span>}
      </button>
      <button
        onClick={() => {
          setOpen((o) => !o);
          if (!props.devices.length) props.onOpenDevices();
        }}
        aria-label="Choose device"
        aria-expanded={open}
        className={`grid h-11 w-7 place-items-center rounded-r-[var(--radius-control)] border-l border-black/25 transition-colors ${tone}`}
      >
        <Icon name="chevronDown" size={14} />
      </button>
      {open && (
        <div
          role="menu"
          className="absolute bottom-full left-0 z-30 mb-2 w-64 animate-rise overflow-hidden rounded-xl border border-white/8 bg-ink-700 py-1 shadow-2xl shadow-black/50"
        >
          {props.devices.length === 0 && (
            <p className="px-3 py-2 text-xs text-muted">Turn the device on once to see the list of devices.</p>
          )}
          {props.devices.map((d, i) => (
            <button
              key={d.deviceId}
              role="menuitemradio"
              aria-checked={d.deviceId === props.selected}
              onClick={() => {
                props.onSelect(d.deviceId);
                setOpen(false);
              }}
              className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-white/5"
            >
              <span className="w-4 text-amber">{d.deviceId === props.selected && <Icon name="check" size={14} />}</span>
              <span className="truncate">{d.label || `Device ${i + 1}`}</span>
            </button>
          ))}
          {props.extra && (
            <button
              role="menuitem"
              onClick={() => {
                props.extra!.onClick();
                setOpen(false);
              }}
              className="mt-1 flex w-full items-center gap-2 border-t border-white/5 px-3 py-2 text-left text-sm text-rose hover:bg-white/5"
            >
              <span className="w-4" />
              {props.extra.label}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
