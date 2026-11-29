import { useState, type FormEvent } from 'react';
import { parseInviteUrl } from '../../../shared/signaling';
import { Button, Field, Screen, inputClass } from '../ui/primitives';
import { Icon } from '../ui/Icon';

interface Props {
  defaultName: string;
  pendingInvite: { roomId: string; token: string } | null;
  onCreate: (name: string) => void;
  onJoin: (roomId: string, token: string, name: string) => void;
  onSettings: () => void;
}

export function HomeScreen({ defaultName, pendingInvite, onCreate, onJoin, onSettings }: Props) {
  const [name, setName] = useState(defaultName);
  const [link, setLink] = useState('');
  const [linkError, setLinkError] = useState<string | null>(null);
  const trimmed = name.trim();

  const submitJoin = (e: FormEvent) => {
    e.preventDefault();
    if (!trimmed) return;
    if (pendingInvite) return onJoin(pendingInvite.roomId, pendingInvite.token, trimmed);
    const parsed = parseInviteUrl(link);
    if (!parsed) {
      setLinkError('That does not look like a watch party link. Copy the whole link, including the part after #.');
      return;
    }
    onJoin(parsed.roomId, parsed.token, trimmed);
  };

  return (
    <Screen>
      <div className="flex items-center justify-between">
        <Logo />
        <button onClick={onSettings} className="rounded-lg p-2 text-muted hover:bg-white/5 hover:text-haze" aria-label="Settings">
          <Icon name="settings" />
        </button>
      </div>

      <h1 className="mt-10 text-[34px] leading-[1.05] font-bold tracking-[-0.02em]" style={{ fontStretch: '85%' }}>
        {pendingInvite ? 'You’re invited to watch together.' : 'Movie night, for two.'}
      </h1>
      <p className="mt-3 max-w-[34ch] text-sm leading-relaxed text-muted">
        Call, chat and watch YouTube in sync with a friend. Everything goes directly between your two browsers.
      </p>

      <form onSubmit={submitJoin} className="mt-8 space-y-5">
        <Field label="Your name" hint="Shown to your friend. Saved on this device only.">
          <input
            className={inputClass}
            value={name}
            maxLength={32}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Sam"
            autoFocus={!defaultName}
            autoComplete="nickname"
          />
        </Field>

        {pendingInvite ? (
          <Button variant="primary" type="submit" disabled={!trimmed} className="w-full py-3 text-[15px]">
            Join watch party
          </Button>
        ) : (
          <>
            <Button variant="primary" disabled={!trimmed} onClick={() => onCreate(trimmed)} className="w-full py-3 text-[15px]">
              Start a watch party
            </Button>

            <div className="flex items-center gap-3 pt-2 text-xs text-muted">
              <span className="h-px flex-1 bg-white/8" />
              or join with a link
              <span className="h-px flex-1 bg-white/8" />
            </div>

            <div>
              <div className="flex gap-2">
                <input
                  className={inputClass}
                  value={link}
                  onChange={(e) => {
                    setLink(e.target.value);
                    setLinkError(null);
                  }}
                  placeholder="Paste invitation link"
                  aria-label="Invitation link"
                  aria-invalid={Boolean(linkError)}
                />
                <Button type="submit" disabled={!trimmed || !link.trim()}>
                  Join
                </Button>
              </div>
              {linkError && <p className="mt-2 text-xs leading-relaxed text-rose">{linkError}</p>}
            </div>
          </>
        )}
      </form>

      <p className="mt-auto pt-10 text-xs leading-relaxed text-muted/80">
        No account needed. Video, audio and chat are peer-to-peer; our server only introduces your browsers to each
        other.
      </p>
    </Screen>
  );
}

export function Logo() {
  return (
    <div className="flex items-center gap-2.5">
      <svg width="26" height="26" viewBox="0 0 26 26" aria-hidden="true">
        <rect width="26" height="26" rx="8" fill="#f4b740" />
        <path d="M10 8.2v9.6a.7.7 0 0 0 1.07.6l7.6-4.8a.7.7 0 0 0 0-1.2l-7.6-4.8A.7.7 0 0 0 10 8.2Z" fill="#15111d" />
      </svg>
      <span className="text-[15px] font-semibold tracking-tight">Watch Party</span>
    </div>
  );
}
