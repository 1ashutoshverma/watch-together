import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { ChatItem } from '../../services/room/room-session';
import type { PlaybackSnapshot } from '../../types/playback';
import { formatClock } from '../../utils/format';
import { LIMITS } from '../../../shared/limits';
import { Avatar } from '../ui/primitives';
import { Icon } from '../ui/Icon';

interface Props {
  items: ChatItem[];
  peerName: string | null;
  connected: boolean;
  onSend: (text: string) => void;
  onAction: (action: { type: 'open-video' | 'resync' | 'open-youtube'; snapshot?: PlaybackSnapshot }) => void;
}

export function ChatPanel({ items, peerName, connected, onSend, onAction }: Props) {
  const listRef = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(true);
  const [unseen, setUnseen] = useState(0);
  const lastCount = useRef(items.length);

  // Stay pinned to the newest message unless the user scrolled up.
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const added = items.length - lastCount.current;
    lastCount.current = items.length;
    if (pinned) el.scrollTop = el.scrollHeight;
    else if (added > 0) setUnseen((n) => n + added);
  }, [items, pinned]);

  const onScroll = () => {
    const el = listRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    setPinned(atBottom);
    if (atBottom) setUnseen(0);
  };

  const jump = () => {
    const el = listRef.current;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    setPinned(true);
    setUnseen(0);
  };

  return (
    <section className="relative flex min-h-[180px] flex-1 flex-col border-t border-white/5" aria-label="Chat">
      <div ref={listRef} onScroll={onScroll} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3" aria-live="polite">
        {items.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center px-6 text-center">
            <p className="text-sm text-haze">Say hi{peerName ? ` to ${peerName}` : ''}.</p>
            <p className="mt-1 text-xs leading-relaxed text-muted">
              Messages go straight to your friend's browser. Nothing is stored on a server.
            </p>
          </div>
        ) : (
          items.map((item, i) => {
            const prev = items[i - 1];
            const grouped =
              item.kind === 'message' && prev?.kind === 'message' && prev.from === item.from && item.ts - prev.ts < 120_000;
            return item.kind === 'system' ? (
              <SystemLine key={item.id} item={item} onAction={onAction} />
            ) : (
              <Message key={item.id} item={item} grouped={grouped} />
            );
          })
        )}
      </div>
      {unseen > 0 && (
        <button
          onClick={jump}
          className="absolute bottom-20 left-1/2 -translate-x-1/2 animate-rise rounded-full bg-amber px-3 py-1.5 text-xs font-semibold text-ink-950 shadow-lg"
        >
          {unseen} new {unseen === 1 ? 'message' : 'messages'}
        </button>
      )}
      <Composer onSend={onSend} connected={connected} peerName={peerName} />
    </section>
  );
}

function SystemLine({
  item,
  onAction,
}: {
  item: Extract<ChatItem, { kind: 'system' }>;
  onAction: Props['onAction'];
}) {
  return (
    <div className={`text-[13px] leading-snug italic ${item.tone === 'warn' ? 'text-amber/90' : 'text-muted'}`}>
      {item.text}
      {item.action && (
        <button
          onClick={() => onAction(item.action!)}
          className="ml-2 rounded-md bg-amber/15 px-2 py-0.5 text-xs font-semibold not-italic text-amber hover:bg-amber/25"
        >
          {item.action.label}
        </button>
      )}
    </div>
  );
}

function Message({ item, grouped }: { item: Extract<ChatItem, { kind: 'message' }>; grouped: boolean }) {
  const self = item.from === 'self';
  return (
    <div className={`flex gap-2.5 ${grouped ? '-mt-1.5' : ''}`}>
      <div className="w-8 shrink-0">{!grouped && <Avatar name={item.name} size={32} />}</div>
      <div className="min-w-0 flex-1">
        {!grouped && (
          <div className="mb-0.5 flex items-baseline gap-2">
            <span className={`text-sm font-semibold ${self ? 'text-amber' : 'text-haze'}`}>{self ? 'You' : item.name}</span>
            <span className="text-[11px] text-muted tabular">{formatClock(item.ts)}</span>
          </div>
        )}
        <div className="flex items-end gap-1.5">
          <p className="text-sm leading-relaxed break-words whitespace-pre-wrap text-haze/95">{item.text}</p>
          {self && (
            <span
              className={`mb-0.5 shrink-0 ${item.status === 'delivered' ? 'text-mint' : 'text-muted'}`}
              title={item.status === 'sending' ? 'Sending when reconnected' : item.status === 'sent' ? 'Sent' : 'Delivered'}
            >
              <Icon name={item.status === 'sending' ? 'clock' : item.status === 'sent' ? 'check' : 'checks'} size={13} />
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

function Composer({ onSend, connected, peerName }: { onSend: (t: string) => void; connected: boolean; peerName: string | null }) {
  const [text, setText] = useState('');
  const ref = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`;
  }, [text]);

  const send = () => {
    if (!text.trim()) return;
    onSend(text);
    setText('');
  };

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    }
  };

  return (
    <div className="border-t border-white/5 px-3 pt-2.5 pb-3">
      <div className="flex items-end gap-2 rounded-xl bg-ink-800 px-3 py-2 focus-within:ring-1 focus-within:ring-amber/50">
        <textarea
          ref={ref}
          rows={1}
          value={text}
          maxLength={LIMITS.MAX_CHAT_LENGTH}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={onKey}
          placeholder={connected ? `Message ${peerName ?? 'your friend'}` : 'Message (sends when connected)'}
          aria-label="Message"
          className="max-h-[120px] min-h-[22px] flex-1 resize-none bg-transparent text-sm leading-relaxed text-haze outline-none placeholder:text-muted/60"
        />
        <button
          onClick={send}
          disabled={!text.trim()}
          aria-label="Send message"
          className="grid h-7 w-7 shrink-0 place-items-center rounded-lg bg-amber text-ink-950 transition-opacity disabled:opacity-30"
        >
          <Icon name="send" size={15} strokeWidth={2.2} />
        </button>
      </div>
    </div>
  );
}
