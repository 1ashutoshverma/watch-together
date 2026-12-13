/**
 * Gives the offscreen document (where the call lives) the few Chrome APIs it is not allowed to use
 * itself. Offscreen documents only get chrome.runtime, so:
 *  - tabs / permissions / scripting / storage calls are forwarded to the background worker,
 *  - tab and window events are forwarded back by the background worker,
 *  - tabs.connect() asks the tab's content script to connect to us (a direct Port, no relay).
 * The rest of the code (PlayerBridge, storage helpers) uses `chrome` unchanged.
 */
export const API_MESSAGE = 'WP_API';
export const EVENT_MESSAGE = 'WP_EVENT';
export const CONNECT_ME_MESSAGE = 'WP_CONNECT_ME';

/** Calls the background worker may run for the offscreen document. */
export const FORWARDED_METHODS = [
  'tabs.get',
  'tabs.query',
  'tabs.update',
  'tabs.create',
  'tabs.sendMessage',
  'permissions.contains',
  'scripting.executeScript',
  'storage.local.get',
  'storage.local.set',
  'storage.local.remove',
  'storage.session.get',
  'storage.session.set',
  'storage.session.remove',
] as const;
export type ForwardedMethod = (typeof FORWARDED_METHODS)[number];

export const FORWARDED_EVENTS = ['tabs.onRemoved', 'tabs.onUpdated', 'tabs.onActivated', 'windows.onFocusChanged', 'storage.onChanged'] as const;
export type ForwardedEvent = (typeof FORWARDED_EVENTS)[number];

type Listener = (...args: unknown[]) => void;

class LocalEvent {
  private readonly listeners = new Set<Listener>();
  addListener = (l: Listener) => void this.listeners.add(l);
  removeListener = (l: Listener) => void this.listeners.delete(l);
  hasListener = (l: Listener) => this.listeners.has(l);
  emit(...args: unknown[]) {
    for (const l of [...this.listeners]) {
      try {
        l(...args);
      } catch (err) {
        console.error(err);
      }
    }
  }
}

async function call(method: ForwardedMethod, ...args: unknown[]): Promise<unknown> {
  const reply = (await chrome.runtime.sendMessage({ type: API_MESSAGE, method, args })) as
    | { ok: true; value: unknown }
    | { ok: false; error: string }
    | undefined;
  if (!reply) throw new Error(`${method}: no reply`);
  if (!reply.ok) throw new Error(reply.error);
  return reply.value;
}

/** A Port whose real connection arrives later, from the content script. */
class VirtualPort {
  readonly onMessage = new LocalEvent();
  readonly onDisconnect = new LocalEvent();
  readonly sender: { tab: { id: number } };
  private real: chrome.runtime.Port | null = null;
  private queue: unknown[] = [];
  private closed = false;

  constructor(
    readonly name: string,
    tabId: number,
    private readonly forget: () => void,
  ) {
    this.sender = { tab: { id: tabId } };
  }

  attach(port: chrome.runtime.Port): void {
    if (this.closed || this.real) {
      port.disconnect();
      return;
    }
    this.real = port;
    port.onMessage.addListener((m: unknown) => this.onMessage.emit(m, this));
    port.onDisconnect.addListener(() => this.fail());
    for (const m of this.queue) port.postMessage(m);
    this.queue = [];
  }

  postMessage(message: unknown): void {
    if (this.closed) throw new Error('Attempting to use a disconnected port object');
    if (this.real) this.real.postMessage(message);
    else this.queue.push(message);
  }

  disconnect(): void {
    if (this.closed) return;
    this.closed = true;
    this.forget();
    try {
      this.real?.disconnect();
    } catch {
      /* gone */
    }
  }

  /** The other side went away (or never came): like a real Port, tell our listeners. */
  fail(): void {
    if (this.closed) return;
    this.closed = true;
    this.forget();
    this.onDisconnect.emit(this);
  }
}

export function installChromeShim(): void {
  const events = Object.fromEntries(FORWARDED_EVENTS.map((name) => [name, new LocalEvent()])) as Record<ForwardedEvent, LocalEvent>;
  const pending = new Map<string, VirtualPort>();

  chrome.runtime.onMessage.addListener((message: unknown, sender: chrome.runtime.MessageSender) => {
    const m = message as { type?: string; name?: ForwardedEvent; args?: unknown[] };
    if (sender.id !== chrome.runtime.id || m?.type !== EVENT_MESSAGE || !m.name || !(m.name in events)) return false;
    events[m.name].emit(...(m.args ?? []));
    return false;
  });

  chrome.runtime.onConnect.addListener((port) => {
    const hash = port.name.lastIndexOf('#');
    if (hash < 0 || port.sender?.id !== chrome.runtime.id || port.sender.tab?.id === undefined) return;
    const vp = pending.get(port.name.slice(hash + 1));
    if (!vp || vp.name !== port.name.slice(0, hash) || vp.sender.tab.id !== port.sender.tab.id) return;
    vp.attach(port);
  });

  const connect = (tabId: number, info?: { name?: string }) => {
    const nonce = crypto.randomUUID();
    const vp = new VirtualPort(info?.name ?? '', tabId, () => pending.delete(nonce));
    pending.set(nonce, vp);
    call('tabs.sendMessage', tabId, { type: CONNECT_ME_MESSAGE, name: vp.name, nonce }).then(
      (reply) => {
        if (!(reply as { ok?: boolean } | undefined)?.ok) vp.fail();
      },
      () => vp.fail(),
    );
    return vp as unknown as chrome.runtime.Port;
  };

  const c = chrome as unknown as Record<string, unknown>;
  c.tabs = {
    get: (...a: unknown[]) => call('tabs.get', ...a),
    query: (...a: unknown[]) => call('tabs.query', ...a),
    update: (...a: unknown[]) => call('tabs.update', ...a),
    create: (...a: unknown[]) => call('tabs.create', ...a),
    sendMessage: (...a: unknown[]) => call('tabs.sendMessage', ...a),
    connect,
    onRemoved: events['tabs.onRemoved'],
    onUpdated: events['tabs.onUpdated'],
    onActivated: events['tabs.onActivated'],
  };
  c.windows = { onFocusChanged: events['windows.onFocusChanged'] };
  c.permissions = {
    contains: (...a: unknown[]) => call('permissions.contains', ...a),
    // Asking needs a click, which happens in the side panel before it calls us: just report.
    request: (...a: unknown[]) => call('permissions.contains', ...a),
  };
  c.scripting = { executeScript: (...a: unknown[]) => call('scripting.executeScript', ...a) };
  const area = (name: 'local' | 'session') => ({
    get: (...a: unknown[]) => call(`storage.${name}.get`, ...a),
    set: (...a: unknown[]) => call(`storage.${name}.set`, ...a),
    remove: (...a: unknown[]) => call(`storage.${name}.remove`, ...a),
  });
  c.storage = { local: area('local'), session: area('session'), onChanged: events['storage.onChanged'] };
}
