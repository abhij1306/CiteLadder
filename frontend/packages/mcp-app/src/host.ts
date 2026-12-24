import { isRecord } from './read';

const PROTOCOL_VERSION = '2026-01-26';

export type HostPort = Readonly<{
  post: (message: unknown) => void;
  listen: (receive: (message: unknown) => void) => () => void;
}>;
export type HostContext = Readonly<Record<string, unknown>>;
export type HostEvents = Readonly<{
  toolInput: (input: unknown, context: HostContext) => void;
  toolResult: (result: Record<string, unknown>) => void;
  toolCancelled: () => void;
  contextChanged: (context: HostContext) => void;
}>;

const parentWindow: HostPort = {
  post: (message) => window.parent.postMessage(message, '*'),
  listen: (receive) => {
    let origin: string | undefined;
    const heard = (event: MessageEvent) => {
      if (event.source !== window.parent) return;
      origin ??= event.origin;
      if (event.origin === origin) receive(event.data);
    };
    window.addEventListener('message', heard);
    return () => window.removeEventListener('message', heard);
  },
};

type Pending = Readonly<{ settle: (result: unknown) => void; refuse: (error: Error) => void }>;

function reportSize(notify: (size: { width: number; height: number }) => void) {
  if (typeof ResizeObserver === 'undefined') return;
  let queued = false;
  let last = '';
  const measure = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      const page = document.documentElement;
      const kept = page.style.height;
      page.style.height = 'max-content';
      const height = Math.ceil(page.getBoundingClientRect().height);
      page.style.height = kept;
      const size = { width: Math.ceil(window.innerWidth), height };
      const key = `${size.width}x${size.height}`;
      if (key === last) return;
      last = key;
      notify(size);
    });
  };
  measure();
  const observer = new ResizeObserver(measure);
  observer.observe(document.documentElement);
  observer.observe(document.body);
}

export async function connectHost({
  app,
  timeoutMs,
  linkTimeoutMs,
  events,
  browse,
  port = parentWindow,
}: Readonly<{
  app: { name: string; version: string };
  timeoutMs: number;
  linkTimeoutMs: number;
  events: HostEvents;
  browse: (url: string) => void;
  port?: HostPort;
}>) {
  const pending = new Map<number, Pending>();
  let nextId = 0;
  let context: HostContext = {};
  const notify = (method: string, params: unknown = {}) =>
    port.post({ jsonrpc: '2.0', method, params });
  const request = (method: string, params: unknown, wait: number | null = timeoutMs) =>
    new Promise<unknown>((settle, refuse) => {
      const id = (nextId += 1);
      const timer =
        wait === null
          ? undefined
          : setTimeout(() => {
              pending.delete(id);
              refuse(new Error(`The host did not answer ${method}`));
            }, wait);
      pending.set(id, {
        settle: (result) => {
          clearTimeout(timer);
          settle(result);
        },
        refuse: (error) => {
          clearTimeout(timer);
          refuse(error);
        },
      });
      port.post({ jsonrpc: '2.0', id, method, params });
    });
  const answer = (id: unknown, method: string) => {
    if (method === 'ping' || method === 'ui/resource-teardown')
      return port.post({ jsonrpc: '2.0', id, result: {} });
    return port.post({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
  };
  const told = (method: string, params: unknown) => {
    const body = isRecord(params) ? params : {};
    switch (method) {
      case 'ui/notifications/tool-input':
        return events.toolInput(body.arguments, context);
      case 'ui/notifications/tool-result':
        return events.toolResult(body);
      case 'ui/notifications/tool-cancelled':
        return events.toolCancelled();
      case 'ui/notifications/host-context-changed':
        context = { ...context, ...body };
        return events.contextChanged(context);
      default:
        return undefined;
    }
  };
  const stopListening = port.listen((message) => {
    if (!isRecord(message) || message.jsonrpc !== '2.0') return;
    if (typeof message.method === 'string') {
      if (message.id === undefined) told(message.method, message.params);
      else answer(message.id, message.method);
      return;
    }
    const waiting = typeof message.id === 'number' ? pending.get(message.id) : undefined;
    if (!waiting || typeof message.id !== 'number') return;
    pending.delete(message.id);
    if (isRecord(message.error)) waiting.refuse(new Error(String(message.error.message)));
    else waiting.settle(message.result);
  });
  let hello: unknown;
  try {
    hello = await request('ui/initialize', {
      appInfo: app,
      appCapabilities: {},
      protocolVersion: PROTOCOL_VERSION,
    });
  } catch (error) {
    stopListening();
    throw error;
  }
  const host = isRecord(hello) ? hello : {};
  context = isRecord(host.hostContext) ? host.hostContext : {};
  const opensLinks = isRecord(host.hostCapabilities) && 'openLinks' in host.hostCapabilities;
  events.contextChanged(context);
  notify('ui/notifications/initialized');
  reportSize((size) => notify('ui/notifications/size-changed', size));
  return {
    openLink: (url: string) =>
      request('ui/open-link', { url }, opensLinks ? null : linkTimeoutMs).then(
        () => undefined,
        () => (opensLinks ? undefined : browse(url)),
      ),
  };
}
