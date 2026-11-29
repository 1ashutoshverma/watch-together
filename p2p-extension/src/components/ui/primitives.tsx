import { useEffect, type ButtonHTMLAttributes, type ReactNode } from 'react';
import { avatarHue, initials } from '../../utils/format';
import { Icon } from './Icon';

type Variant = 'primary' | 'secondary' | 'ghost' | 'danger';

const variants: Record<Variant, string> = {
  primary: 'bg-amber text-ink-950 hover:bg-[#f7c75f] active:bg-amber-deep font-semibold',
  secondary: 'bg-ink-700 text-haze hover:bg-ink-600 border border-white/5',
  ghost: 'text-muted hover:text-haze hover:bg-white/5',
  danger: 'bg-rose/15 text-rose hover:bg-rose/25',
};

export function Button({
  variant = 'secondary',
  className = '',
  children,
  ...rest
}: { variant?: Variant } & ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button
      type="button"
      className={`inline-flex items-center justify-center gap-2 rounded-[var(--radius-control)] px-4 py-2.5 text-sm transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${variants[variant]} ${className}`}
      {...rest}
    >
      {children}
    </button>
  );
}

export function Avatar({ name, size = 56 }: { name: string; size?: number }) {
  const hue = avatarHue(name || '?');
  return (
    <div
      className="grid shrink-0 place-items-center rounded-full font-semibold text-ink-950 select-none"
      style={{
        width: size,
        height: size,
        fontSize: size * 0.38,
        background: `oklch(0.82 0.09 ${hue})`,
      }}
      aria-hidden="true"
    >
      {initials(name)}
    </div>
  );
}

export function Spinner({ size = 18 }: { size?: number }) {
  return (
    <span
      className="inline-block animate-spin rounded-full border-2 border-ink-600 border-t-amber"
      style={{ width: size, height: size }}
      role="status"
      aria-label="Loading"
    />
  );
}

export function Toast({
  text,
  tone,
  onDismiss,
}: {
  text: string;
  tone: 'info' | 'warn';
  onDismiss: () => void;
}) {
  useEffect(() => {
    const t = setTimeout(onDismiss, 5000);
    return () => clearTimeout(t);
  }, [text, onDismiss]);
  return (
    <div
      role="status"
      className={`pointer-events-auto flex animate-rise items-start gap-2 rounded-xl px-3 py-2.5 text-sm shadow-lg shadow-black/40 ${
        tone === 'warn' ? 'bg-[#3a2a1a] text-amber' : 'bg-ink-600 text-haze'
      }`}
    >
      <span className="flex-1 leading-snug">{text}</span>
      <button onClick={onDismiss} className="text-current/70 hover:text-current" aria-label="Dismiss">
        <Icon name="x" size={14} />
      </button>
    </div>
  );
}

export function Screen({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <div className={`flex min-h-full flex-col px-5 py-6 ${className}`}>{children}</div>;
}

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <label className="block">
      <span className="mb-1.5 block text-sm text-muted">{label}</span>
      {children}
      {hint && <span className="mt-1.5 block text-xs leading-relaxed text-muted/80">{hint}</span>}
    </label>
  );
}

export const inputClass =
  'w-full rounded-[var(--radius-control)] border border-white/8 bg-ink-800 px-3.5 py-2.5 text-sm text-haze placeholder:text-muted/60 outline-none focus:border-amber/60';
