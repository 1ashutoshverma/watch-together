import { useState } from 'react';
import type { RoomSnapshot } from '../../services/room/room-session';
import { Button, Screen } from '../ui/primitives';
import { Icon } from '../ui/Icon';
import { ConnectionSteps } from './ConnectionSteps';
import { Logo } from './HomeScreen';
import { IS_LOCAL_SIGNALING } from '../../config';

/** Host: shareable link + live progress while waiting for the friend. */
export function InviteScreen({ snap, onCancel }: { snap: RoomSnapshot; onCancel: () => void }) {
  const [copied, setCopied] = useState(false);
  const url = snap.inviteUrl;

  const copy = async () => {
    if (!url) return;
    await navigator.clipboard.writeText(url);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <Screen>
      <Logo />
      <h1 className="mt-9 text-[26px] leading-tight font-bold tracking-[-0.015em]" style={{ fontStretch: '88%' }}>
        {snap.phase === 'creating' ? 'Setting up your room…' : 'Send this link to your friend'}
      </h1>
      <p className="mt-2 text-sm leading-relaxed text-muted">
        They open it in Chrome, and you're connected automatically. Works over WhatsApp, Telegram, Discord or anything
        else.
      </p>

      {IS_LOCAL_SIGNALING && (
        <p role="alert" className="mt-5 rounded-[var(--radius-control)] bg-rose/10 px-3 py-2.5 text-xs leading-relaxed text-rose">
          Test build: this link points to this computer (localhost), so it only works here. To invite someone else,
          deploy the signaling service and rebuild with its URL (see README → Deploying).
        </p>
      )}

      <div className="ticket mt-7 rounded-[var(--radius-tile)] px-5 pt-4 pb-5">
        <p className="text-xs text-muted">Invitation for one guest</p>
        <p className="mt-1.5 font-medium break-all text-[13px] leading-relaxed text-haze/90 select-all" data-testid="invite-url">
          {url ?? '…'}
        </p>
        <div className="perforation my-4" />
        <Button variant="primary" onClick={copy} disabled={!url} className="w-full">
          <Icon name={copied ? 'check' : 'copy'} size={16} />
          {copied ? 'Link copied' : 'Copy link'}
        </Button>
      </div>

      <div className="mt-8">
        <ConnectionSteps snap={snap} />
      </div>

      <div className="mt-auto pt-8">
        <p className="mb-3 text-xs leading-relaxed text-muted/80">
          You can close this panel: the party keeps running. The link stops working when you leave or after 6 hours.
        </p>
        <Button variant="ghost" onClick={onCancel} className="w-full">
          Cancel watch party
        </Button>
      </div>
    </Screen>
  );
}

/** Guest (and host after the friend joined): progress until the P2P link is up. */
export function ConnectingScreen({ snap, onCancel }: { snap: RoomSnapshot; onCancel: () => void }) {
  const peer = snap.peer?.name;
  return (
    <Screen>
      <Logo />
      <div className="mt-12 flex items-center gap-3">
        <span className="relative grid h-11 w-11 place-items-center">
          <span className="absolute inset-0 animate-breathe rounded-full bg-amber/25" />
          <span className="h-3 w-3 rounded-full bg-amber" />
        </span>
        <h1 className="text-[24px] leading-tight font-bold tracking-[-0.015em]" style={{ fontStretch: '88%' }}>
          {peer ? `Connecting to ${peer}` : 'Joining the watch party'}
        </h1>
      </div>
      <div className="mt-8">
        <ConnectionSteps snap={snap} />
      </div>
      <p className="mt-8 text-xs leading-relaxed text-muted/80">
        Your camera and microphone stay off until you turn them on.
      </p>
      <div className="mt-auto pt-8">
        <Button variant="ghost" onClick={onCancel} className="w-full">
          Cancel
        </Button>
      </div>
    </Screen>
  );
}
