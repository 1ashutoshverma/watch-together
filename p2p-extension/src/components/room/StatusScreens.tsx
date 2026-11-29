import type { EndReason, RoomError } from '../../services/room/room-session';
import { Button, Screen } from '../ui/primitives';
import { Icon } from '../ui/Icon';
import { Logo } from './HomeScreen';

export function FailureScreen({
  error,
  onRetry,
  onHome,
  onSettings,
}: {
  error: RoomError;
  onRetry: () => void;
  onHome: () => void;
  onSettings: () => void;
}) {
  const networkIssue = error.code === 'ICE_FAILED' || error.code === 'CONNECT_TIMEOUT';
  return (
    <Screen>
      <Logo />
      <div className="mt-12 grid h-11 w-11 place-items-center rounded-full bg-rose/12 text-rose">
        <Icon name="alert" size={20} />
      </div>
      <h1 className="mt-4 text-[24px] leading-tight font-bold tracking-[-0.015em]" style={{ fontStretch: '88%' }}>
        {error.title}
      </h1>
      <p className="mt-2 text-sm leading-relaxed text-muted" role="alert">
        {error.message}
      </p>
      <div className="mt-8 space-y-2.5">
        {error.canRetry && (
          <Button variant="primary" onClick={onRetry} className="w-full">
            Try again
          </Button>
        )}
        {networkIssue && (
          <Button onClick={onSettings} className="w-full">
            Add a TURN server
          </Button>
        )}
        <Button variant="ghost" onClick={onHome} className="w-full">
          Back to start
        </Button>
      </div>
    </Screen>
  );
}

const END_COPY: Record<EndReason, [string, string]> = {
  host_left: ['The host ended the watch party', 'Thanks for watching together. Ask for a new link to watch again.'],
  host_timeout: ['The host disconnected', 'They did not come back in time, so the watch party ended.'],
  expired: ['This watch party expired', 'Watch parties close after 12 hours or when the room is no longer reachable.'],
  inactive: ['Ended after inactivity', 'Nobody was connected for a while, so the room closed.'],
  left: ['You left the watch party', 'Start a new one whenever you like.'],
  removed: ['You were removed', 'Your session ended.'],
};

export function EndedScreen({ reason, onHome }: { reason: EndReason; onHome: () => void }) {
  const [title, body] = END_COPY[reason];
  return (
    <Screen>
      <Logo />
      <h1 className="mt-14 text-[26px] leading-tight font-bold tracking-[-0.015em]" style={{ fontStretch: '88%' }}>
        {title}
      </h1>
      <p className="mt-2 text-sm leading-relaxed text-muted">{body}</p>
      <p className="mt-6 text-xs leading-relaxed text-muted/80">
        Chat from this session was never saved anywhere and is cleared when you leave this screen.
      </p>
      <Button variant="primary" onClick={onHome} className="mt-8 w-full">
        Start a new watch party
      </Button>
    </Screen>
  );
}
