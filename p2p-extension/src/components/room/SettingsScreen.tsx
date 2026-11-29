import { useState } from 'react';
import { DEFAULT_PREFERENCES, preferencesSchema, type Preferences } from '../../services/extension/storage';
import { Button, Field, Screen, inputClass } from '../ui/primitives';
import { Icon } from '../ui/Icon';

interface Props {
  prefs: Preferences;
  inRoom: boolean;
  onSave: (prefs: Preferences) => void;
  onBack: () => void;
}

const splitUrls = (text: string) =>
  text
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);

export function SettingsScreen({ prefs, inRoom, onSave, onBack }: Props) {
  const [name, setName] = useState(prefs.displayName);
  const [stun, setStun] = useState(prefs.stunUrls.join('\n'));
  const [turnUrls, setTurnUrls] = useState(prefs.turn?.urls.join('\n') ?? '');
  const [turnUser, setTurnUser] = useState(prefs.turn?.username ?? '');
  const [turnPass, setTurnPass] = useState(prefs.turn?.credential ?? '');
  const [forceRelay, setForceRelay] = useState(prefs.forceRelay);
  const [joinCam, setJoinCam] = useState(prefs.joinWithCamera);
  const [joinMic, setJoinMic] = useState(prefs.joinWithMic);
  const [shared, setShared] = useState(prefs.sharedControls);
  const [ignoreBelow, setIgnoreBelow] = useState(String(prefs.ignoreDriftBelowSec));
  const [seekAbove, setSeekAbove] = useState(String(prefs.seekDriftAboveSec));
  const [error, setError] = useState<string | null>(null);

  const save = () => {
    const turn = splitUrls(turnUrls);
    const candidate = {
      ...prefs,
      displayName: name.trim(),
      stunUrls: splitUrls(stun),
      turn: turn.length ? { urls: turn, username: turnUser, credential: turnPass } : null,
      forceRelay: forceRelay && turn.length > 0,
      joinWithCamera: joinCam,
      joinWithMic: joinMic,
      sharedControls: shared,
      ignoreDriftBelowSec: Number(ignoreBelow),
      seekDriftAboveSec: Number(seekAbove),
    };
    const parsed = preferencesSchema.safeParse(candidate);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const where = issue?.path.join('.') ?? '';
      setError(
        where.startsWith('stunUrls') || where.startsWith('turn')
          ? 'Server URLs must start with stun:, stuns:, turn: or turns:.'
          : where.includes('Drift')
            ? 'Sync thresholds: "ignore below" 0.05–2 s, "jump above" 0.3–10 s.'
            : (issue?.message ?? 'Check the values and try again.'),
      );
      return;
    }
    if (parsed.data.ignoreDriftBelowSec >= parsed.data.seekDriftAboveSec) {
      setError('"Ignore drift below" must be smaller than "jump when drift exceeds".');
      return;
    }
    onSave(parsed.data);
  };

  return (
    <Screen className="gap-0">
      <div className="flex items-center gap-2">
        <button onClick={onBack} className="-ml-2 rounded-lg p-2 text-muted hover:bg-white/5 hover:text-haze" aria-label="Back">
          <Icon name="chevronLeft" />
        </button>
        <h1 className="text-lg font-semibold">Settings</h1>
      </div>

      <div className="mt-5 space-y-8">
        <Group title="You">
          <Field label="Display name">
            <input className={inputClass} value={name} maxLength={32} onChange={(e) => setName(e.target.value)} />
          </Field>
          <Toggle label="Turn on my microphone when I join" checked={joinMic} onChange={setJoinMic} />
          <Toggle label="Turn on my camera when I join" checked={joinCam} onChange={setJoinCam} />
        </Group>

        <Group title="Playback sync">
          <Toggle
            label="Shared controls by default"
            hint="When off, only the host can play, pause and seek. Guests follow along."
            checked={shared}
            onChange={setShared}
          />
          <div className="grid grid-cols-2 gap-3">
            <Field label="Ignore drift below (s)">
              <input className={inputClass} inputMode="decimal" value={ignoreBelow} onChange={(e) => setIgnoreBelow(e.target.value)} />
            </Field>
            <Field label="Jump when drift exceeds (s)">
              <input className={inputClass} inputMode="decimal" value={seekAbove} onChange={(e) => setSeekAbove(e.target.value)} />
            </Field>
          </div>
          <p className="text-xs leading-relaxed text-muted/80">
            Between the two values playback speeds up or slows down slightly until you're back in sync.
          </p>
        </Group>

        <Group title="Connection">
          <Field label="STUN servers" hint="One per line. Used to discover your public address.">
            <textarea className={`${inputClass} min-h-[64px] font-[inherit]`} value={stun} onChange={(e) => setStun(e.target.value)} />
          </Field>
          <Field
            label="TURN servers (optional)"
            hint="Needed on networks that block direct connections. Use short-lived credentials from your TURN provider; they stay on this device."
          >
            <textarea
              className={`${inputClass} min-h-[52px]`}
              value={turnUrls}
              placeholder="turn:turn.example.com:3478"
              onChange={(e) => setTurnUrls(e.target.value)}
            />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="TURN username">
              <input className={inputClass} value={turnUser} onChange={(e) => setTurnUser(e.target.value)} autoComplete="off" />
            </Field>
            <Field label="TURN credential">
              <input
                className={inputClass}
                type="password"
                value={turnPass}
                onChange={(e) => setTurnPass(e.target.value)}
                autoComplete="off"
              />
            </Field>
          </div>
          <Toggle
            label="Always relay through TURN"
            hint="For testing restrictive networks. Requires a TURN server."
            checked={forceRelay}
            onChange={setForceRelay}
          />
          {inRoom && <p className="text-xs text-amber/90">Connection changes apply the next time you connect.</p>}
        </Group>
      </div>

      {error && (
        <p role="alert" className="mt-6 text-sm text-rose">
          {error}
        </p>
      )}
      <div className="mt-6 flex gap-2 pb-2">
        <Button variant="primary" onClick={save} className="flex-1">
          Save settings
        </Button>
        <Button
          variant="ghost"
          onClick={() => {
            setStun(DEFAULT_PREFERENCES.stunUrls.join('\n'));
            setIgnoreBelow(String(DEFAULT_PREFERENCES.ignoreDriftBelowSec));
            setSeekAbove(String(DEFAULT_PREFERENCES.seekDriftAboveSec));
          }}
        >
          Reset defaults
        </Button>
      </div>
    </Screen>
  );
}

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-4">
      <h2 className="text-sm font-semibold text-haze">{title}</h2>
      {children}
    </section>
  );
}

function Toggle({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label className="flex cursor-pointer items-start justify-between gap-4">
      <span>
        <span className="block text-sm">{label}</span>
        {hint && <span className="mt-0.5 block text-xs leading-relaxed text-muted/80">{hint}</span>}
      </span>
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="peer sr-only"
      />
      <span
        aria-hidden="true"
        className="relative mt-0.5 h-5 w-9 shrink-0 rounded-full bg-ink-600 transition-colors peer-checked:bg-amber peer-focus-visible:outline-2 peer-focus-visible:outline-amber after:absolute after:top-0.5 after:left-0.5 after:h-4 after:w-4 after:rounded-full after:bg-haze after:transition-transform peer-checked:after:translate-x-4"
      />
    </label>
  );
}
