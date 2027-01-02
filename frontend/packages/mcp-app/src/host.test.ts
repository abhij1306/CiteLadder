import { AppBridge } from '@modelcontextprotocol/ext-apps/app-bridge';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { startApp } from './app';
import { connectHost, type HostEvents, type HostPort } from './host';
import { HOST_COLORS } from './host-look';

type Wire = Parameters<AppBridge['connect']>[0];

function link() {
  const sent: { method?: string }[] = [];
  let toPage: (message: unknown) => void = () => undefined;
  const transport: Wire = {
    start: () => Promise.resolve(),
    close: () => Promise.resolve(),
    send: (message) => {
      queueMicrotask(() => toPage(structuredClone(message)));
      return Promise.resolve();
    },
  };
  const port: HostPort = {
    post: (message) => {
      sent.push(message as { method?: string });
      queueMicrotask(() => transport.onmessage?.(structuredClone(message) as never));
    },
    listen: (receive) => {
      toPage = receive;
      return () => {
        toPage = () => undefined;
      };
    },
  };
  return { transport, port, sent, deliver: (message: unknown) => toPage(message) };
}

function events(): { [K in keyof HostEvents]: ReturnType<typeof vi.fn<HostEvents[K]>> } {
  return {
    toolInput: vi.fn(),
    toolResult: vi.fn(),
    toolCancelled: vi.fn(),
    contextChanged: vi.fn(),
  };
}

const app = { name: 'CiteLadder analytics', version: '1.0.0' };

function testHost(capabilities: ConstructorParameters<typeof AppBridge>[2] = {}) {
  const wire = link();
  const bridge = new AppBridge(null, { name: 'Test host', version: '1.0.0' }, capabilities, {
    hostContext: {
      theme: 'dark',
      toolInfo: { tool: { name: 'render_visibility', inputSchema: { type: 'object' } } },
    },
  });
  const ready = new Promise<void>((resolve) => {
    bridge.oninitialized = () => resolve();
  });
  return { ...wire, bridge, ready };
}

async function connected(capabilities: ConstructorParameters<typeof AppBridge>[2] = {}) {
  const { transport, port, sent, deliver, bridge, ready } = testHost(capabilities);
  await bridge.connect(transport);
  const heard = events();
  const browse = vi.fn<(url: string) => void>();
  const host = await connectHost({
    app,
    timeoutMs: 1_000,
    linkTimeoutMs: 30,
    events: heard,
    browse,
    port,
  });
  await ready;
  return { bridge, host, heard, sent, deliver, browse };
}

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  for (const { name } of [...document.documentElement.attributes])
    document.documentElement.removeAttribute(name);
});

describe('MCP Apps host link', () => {
  it('completes the official host handshake and receives its tool input and result', async () => {
    const { bridge, heard } = await connected({ openLinks: {} });
    expect(bridge.getAppVersion()).toEqual(app);
    expect(heard.contextChanged).toHaveBeenLastCalledWith(
      expect.objectContaining({ theme: 'dark' }),
    );
    await bridge.sendToolInput({ arguments: { project_id: 'p', view: 'trends' } });
    await bridge.sendToolResult({
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { surface: 'citeladder_analytics' },
    });
    await vi.waitFor(() => expect(heard.toolResult).toHaveBeenCalled());
    expect(heard.toolInput).toHaveBeenCalledWith(
      { project_id: 'p', view: 'trends' },
      expect.objectContaining({ toolInfo: expect.objectContaining({ tool: expect.anything() }) }),
    );
    expect(heard.toolResult.mock.calls[0]?.[0]).toMatchObject({
      structuredContent: { surface: 'citeladder_analytics' },
    });
  });
  it('keeps the theme when the host changes another part of its context', async () => {
    const { bridge, heard } = await connected();
    await bridge.sendHostContextChange({ displayMode: 'inline' });
    await vi.waitFor(() =>
      expect(heard.contextChanged).toHaveBeenLastCalledWith(
        expect.objectContaining({ theme: 'dark', displayMode: 'inline' }),
      ),
    );
  });
  it('leaves a link to a host that opens links, whatever it answers', async () => {
    const { bridge, host, browse } = await connected({ openLinks: {} });
    const asked: string[] = [];
    bridge.onopenlink = ({ url }) => {
      asked.push(url);
      if (url.endsWith('/denied')) return Promise.reject(new Error('Link opening denied by user'));
      return Promise.resolve(url.endsWith('/blocked') ? { isError: true } : {});
    };
    const urls = ['insights', 'blocked', 'denied'].map(
      (path) => `https://app.example.test/${path}`,
    );
    for (const url of urls) await host.openLink(url);
    expect(asked).toEqual(urls);
    expect(browse).not.toHaveBeenCalled();
  });
  it('waits for a host that opens links, however long its user takes to answer', async () => {
    const { bridge, host, browse } = await connected({ openLinks: {} });
    let answer = (): void => undefined;
    const answered = new Promise<void>((resolve) => {
      answer = resolve;
    });
    bridge.onopenlink = async () => {
      await answered;
      return {};
    };
    vi.useFakeTimers();
    const opening = host.openLink('https://app.example.test/insights');
    await vi.advanceTimersByTimeAsync(60_000);
    answer();
    await opening;
    vi.useRealTimers();
    expect(browse).not.toHaveBeenCalled();
  });
  it('opens the link in the browser when the host has no link support', async () => {
    const { host, browse } = await connected();
    await host.openLink('https://app.example.test/a');
    expect(browse.mock.calls).toEqual([['https://app.example.test/a']]);
  });
  it('answers teardown and ping, and refuses a request it does not know', async () => {
    const { bridge, sent, deliver } = await connected();
    await expect(bridge.teardownResource({})).resolves.toEqual({});
    deliver({ jsonrpc: '2.0', id: 'ping-1', method: 'ping' });
    deliver({ jsonrpc: '2.0', id: 'x-1', method: 'ui/unknown' });
    expect(sent).toContainEqual({ jsonrpc: '2.0', id: 'ping-1', result: {} });
    expect(sent).toContainEqual(
      expect.objectContaining({ id: 'x-1', error: expect.objectContaining({ code: -32601 }) }),
    );
  });
  it('reports its size to the host once connected', async () => {
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {
          return undefined;
        }
      },
    );
    vi.stubGlobal('requestAnimationFrame', (frame: FrameRequestCallback) => {
      frame(0);
      return 0;
    });
    const { sent } = await connected();
    expect(sent).toContainEqual({
      jsonrpc: '2.0',
      method: 'ui/notifications/size-changed',
      params: { width: window.innerWidth, height: 0 },
    });
  });
  it('hears only its parent window', async () => {
    const frame = document.createElement('iframe');
    document.body.append(frame);
    const parent = frame.contentWindow;
    if (!parent) throw new Error('The test frame has no window.');
    parent.addEventListener('message', ({ data }) => {
      if (data.method === 'ui/initialize')
        window.dispatchEvent(
          new MessageEvent('message', {
            data: { jsonrpc: '2.0', id: data.id, result: {} },
            source: parent,
          }),
        );
    });
    vi.stubGlobal('parent', parent);
    const heard = events();
    await connectHost({ app, timeoutMs: 1_000, linkTimeoutMs: 30, events: heard, browse: vi.fn() });
    const result = { jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: {} };
    window.dispatchEvent(new MessageEvent('message', { data: result, source: window }));
    window.dispatchEvent(
      new MessageEvent('message', { data: result, source: parent, origin: 'https://other.test' }),
    );
    expect(heard.toolResult).not.toHaveBeenCalled();
    window.dispatchEvent(new MessageEvent('message', { data: result, source: parent }));
    expect(heard.toolResult).toHaveBeenCalledTimes(1);
  });
  it('fails to connect when no host answers', async () => {
    const port: HostPort = { post: () => undefined, listen: () => () => undefined };
    await expect(
      connectHost({
        app,
        timeoutMs: 5,
        linkTimeoutMs: 5,
        events: events(),
        browse: vi.fn(),
        port,
      }),
    ).rejects.toThrow('The host did not answer ui/initialize');
  });
});

describe('MCP page in a host', () => {
  const project = '11111111-1111-4111-8111-111111111111';
  const application = 'https://app.example.test/insights';
  const overview = {
    surface: 'citeladder_analytics',
    selection: { project_id: project, view: 'overview' },
    evidence: {
      created_at: '2026-10-03T12:00:00Z',
      visibility_rate: 0.5,
      owned_citation_rate: 0,
      rankings: [],
    },
    links: { application },
  };
  async function started() {
    const { transport, port, bridge, ready } = testHost({ openLinks: {} });
    await bridge.connect(transport);
    const root = document.createElement('div');
    document.body.append(root);
    const browse = vi.fn<(url: string) => void>();
    await startApp({ root, browse, port });
    await ready;
    await bridge.sendToolInput({ arguments: { project_id: project } });
    return { bridge, browse };
  }
  it("draws the host's tool result in the host's theme and leaves its link to the host", async () => {
    const { bridge, browse } = await started();
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(screen.getByText('Loading CiteLadder evidence…')).toBeInTheDocument();
    await bridge.sendToolResult({ content: [], structuredContent: overview });
    expect(await screen.findByRole('heading', { name: 'AI visibility' })).toBeInTheDocument();
    const opened: string[] = [];
    bridge.onopenlink = ({ url }) => {
      opened.push(url);
      return Promise.resolve({});
    };
    await userEvent.setup().click(screen.getByRole('link', { name: 'Open in CiteLadder' }));
    await vi.waitFor(() => expect(opened).toEqual([application]));
    expect(browse).not.toHaveBeenCalled();
  });
  it("wears the host's colors and keeps inside its safe area, or its own colors when any is missing", async () => {
    const { bridge } = await started();
    const page = document.documentElement;
    const text = '--color-text-primary';
    const variables = Object.fromEntries(HOST_COLORS.map((name) => [name, 'rgb(1, 2, 3)']));
    const change = (styles: Record<string, string>) =>
      bridge.sendHostContextChange({
        styles: { variables: styles as never },
        safeAreaInsets: { top: 0, right: 8, bottom: 34, left: 8 },
      });
    expect(page.hasAttribute('data-host-colors')).toBe(false);
    await change(variables);
    await vi.waitFor(() => expect(page.hasAttribute('data-host-colors')).toBe(true));
    expect(page.style.getPropertyValue(text)).toBe('rgb(1, 2, 3)');
    expect(page.style.colorScheme).toBe('dark');
    expect(page.style.getPropertyValue('--safe-bottom')).toBe('34px');
    const { [text]: _missing, ...partial } = variables;
    await change(partial);
    await vi.waitFor(() => expect(page.hasAttribute('data-host-colors')).toBe(false));
    expect(page.style.getPropertyValue('--color-background-primary')).toBe('');
  });
  it('shows a failed tool call as unavailable, never as an empty measurement', async () => {
    const { bridge } = await started();
    await bridge.sendToolResult({ content: [{ type: 'text', text: 'refused' }], isError: true });
    expect((await screen.findByRole('alert')).textContent).toMatch(/unavailable/u);
  });
  it('asks to connect when no host answers', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    vi.useFakeTimers();
    const starting = startApp({
      root,
      browse: vi.fn(),
      port: { post: () => undefined, listen: () => () => undefined },
    });
    await vi.runAllTimersAsync();
    await starting;
    vi.useRealTimers();
    expect(screen.getByRole('alert').textContent).toMatch(/Connect your CiteLadder account/u);
  });
});
