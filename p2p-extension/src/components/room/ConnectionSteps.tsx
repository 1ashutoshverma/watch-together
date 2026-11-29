import type { RoomSnapshot } from '../../services/room/room-session';
import { Icon } from '../ui/Icon';
import { Spinner } from '../ui/primitives';

type StepState = 'done' | 'active' | 'pending';

export function connectionSteps(snap: RoomSnapshot): Array<{ label: string; state: StepState }> {
  const peerName = snap.peer?.name ?? 'your friend';
  const pc = snap.peerConnection;
  const linked = pc === 'connected';
  const channelOpen = snap.channel === 'open';
  const hasPeer = Boolean(snap.peer);

  if (snap.role === 'guest') {
    const joined = snap.phase !== 'joining';
    return [
      { label: 'Joining the watch party', state: joined ? 'done' : 'active' },
      { label: 'Establishing a direct connection', state: !joined ? 'pending' : linked ? 'done' : 'active' },
      { label: 'Connecting audio, video and chat', state: !linked ? 'pending' : channelOpen ? 'done' : 'active' },
    ];
  }
  const created = snap.phase !== 'creating';
  return [
    { label: 'Creating room', state: created ? 'done' : 'active' },
    { label: hasPeer ? `${peerName} joined` : 'Waiting for your friend', state: !created ? 'pending' : hasPeer ? 'done' : 'active' },
    { label: 'Establishing a direct connection', state: !hasPeer ? 'pending' : linked ? 'done' : 'active' },
    { label: 'Connecting audio, video and chat', state: !linked ? 'pending' : channelOpen ? 'done' : 'active' },
  ];
}

export function ConnectionSteps({ snap }: { snap: RoomSnapshot }) {
  return (
    <ol className="space-y-3.5" aria-label="Connection progress">
      {connectionSteps(snap).map((step) => (
        <li key={step.label} className="flex items-center gap-3 text-sm">
          <span className="grid h-6 w-6 shrink-0 place-items-center">
            {step.state === 'done' ? (
              <span className="grid h-6 w-6 place-items-center rounded-full bg-mint/15 text-mint">
                <Icon name="check" size={14} strokeWidth={2.4} />
              </span>
            ) : step.state === 'active' ? (
              <Spinner size={18} />
            ) : (
              <span className="h-2 w-2 rounded-full bg-ink-600" />
            )}
          </span>
          <span className={step.state === 'pending' ? 'text-muted/70' : step.state === 'active' ? 'text-haze' : 'text-muted'}>
            {step.label}
          </span>
        </li>
      ))}
    </ol>
  );
}
