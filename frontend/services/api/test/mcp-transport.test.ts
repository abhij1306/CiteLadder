import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.ts';
import type { AppEnv } from '../src/context.ts';
import type { Database } from '../src/db/database.ts';
import { registerMcpRoutes } from '../src/mcp/server.ts';
import { authenticateMcp } from '../src/mcp/token-auth.ts';
import { admitToolCall } from '../src/mcp/registration.ts';
import { dispatchTool } from '../src/mcp/tools.ts';
import { ApiError } from '../src/errors.ts';
import { retrievalDocument } from '../src/mcp/retrieval.ts';
import { appResource } from '../src/mcp/app-resource.ts';

vi.mock('../src/mcp/app-resource.ts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/mcp/app-resource.ts')>()),
  readAppResource: vi.fn(async () => ({
    contents: [
      {
        uri: 'ui://citeladder/analytics/v1',
        mimeType: 'text/html;profile=mcp-app',
        text: '<!doctype html><div id="root"></div>',
        _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
      },
    ],
  })),
}));

vi.mock('../src/mcp/token-auth.ts', () => ({ authenticateMcp: vi.fn() }));
// Budgets are PostgreSQL counters.
vi.mock('../src/mcp/registration.ts', () => ({ admitToolCall: vi.fn() }));
// The real catalogue and argument validation; only the database reads are stubbed.
vi.mock('../src/mcp/tools.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/mcp/tools.ts')>();
  return { ...actual, dispatchTool: vi.fn(actual.dispatchTool) };
});
const realDispatch = (
  await vi.importActual<typeof import('../src/mcp/tools.ts')>('../src/mcp/tools.ts')
).dispatchTool;
const db = {} as Database;
function app() {
  const config = loadConfig({
    APP_ENV: 'test',
    DATABASE_URL: 'postgresql://test:test@127.0.0.1/test',
    MCP_TOKEN: process.env.MCP_TOKEN,
    FRONTEND_URL: process.env.FRONTEND_URL,
  });
  const result = new Hono<AppEnv>();
  registerMcpRoutes(result, config, db);
  result.get('/health', (c) => c.text('ok'));
  return result;
}
async function rpc(response: Response) {
  return (await response.json()) as {
    result: Record<string, unknown>;
    error: { code: number; data: unknown };
  };
}
const meta = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
  'io.modelcontextprotocol/clientCapabilities': {},
};
function request(
  method: string,
  params: Record<string, unknown> = {},
  modern = false,
  headers: Record<string, string> = {},
) {
  return {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(modern
        ? {
            'mcp-protocol-version': '2026-07-28',
            'mcp-method': method,
            ...(typeof (params.name ?? params.uri) === 'string'
              ? { 'mcp-name': String(params.name ?? params.uri) }
              : {}),
          }
        : {}),
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method,
      params: modern ? { ...params, _meta: meta } : params,
    }),
  };
}
beforeEach(() => {
  vi.stubEnv('MCP_TOKEN', 'local-token');
  vi.stubEnv('FRONTEND_URL', 'https://app.example.test');
  vi.mocked(authenticateMcp).mockResolvedValue({
    userId: 'user',
    grantId: 'grant',
    workspaceIds: ['workspace'],
    tokenHash: 'hash',
  });
  vi.mocked(dispatchTool).mockResolvedValue({ projects: [{ id: 'project' }] });
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});
describe('hosted MCP transport', () => {
  it('advertises the interactive app on its presentation tools on both protocol lifecycles', async () => {
    for (const modern of [false, true]) {
      const service = app();
      const listing = (
        await rpc(
          await service.request(
            'https://protocol.example.test/mcp',
            request('tools/list', {}, modern),
          ),
        )
      ).result;
      expect([listing.ttlMs, listing.cacheScope]).toEqual(
        modern ? [3_600_000, 'private'] : [undefined, undefined],
      );
      const listed = listing.tools as Record<string, unknown>[];
      expect(listed.find((tool) => tool.name === 'list_projects')).not.toHaveProperty('_meta');
      expect(listed.filter((tool) => tool._meta).map((tool) => [tool.name, tool._meta])).toEqual(
        ['render_visibility', 'render_site_health'].map((name) => [
          name,
          { ui: { resourceUri: 'ui://citeladder/analytics/v1' } },
        ]),
      );
      expect(
        (
          await rpc(
            await service.request(
              'https://protocol.example.test/mcp',
              request('resources/list', {}, modern),
            ),
          )
        ).result.resources,
      ).toEqual([appResource]);
      const loaded = await rpc(
        await service.request(
          'https://protocol.example.test/mcp',
          request('resources/read', { uri: appResource.uri }, modern),
        ),
      );
      expect(loaded.result.contents).toEqual([expect.objectContaining({ uri: appResource.uri })]);
      expect([loaded.result.ttlMs, loaded.result.cacheScope]).toEqual(
        modern ? [3_600_000, 'public'] : [undefined, undefined],
      );
    }
    expect(dispatchTool).not.toHaveBeenCalled();
    vi.mocked(authenticateMcp).mockResolvedValueOnce(null);
    expect(
      (
        await app().request(
          'https://protocol.example.test/mcp',
          request('resources/read', { uri: appResource.uri }),
        )
      ).status,
    ).toBe(401);
  });
  it('spends the tool-call budget on a project resource read and reports its refusal', async () => {
    const uri = 'citeladder://projects/5f0c1f39-6a0e-4b52-9a53-0a4a7e0f0c11/context';
    const read = async () =>
      app().request('https://protocol.example.test/mcp', request('resources/read', { uri }, true));
    expect((await read()).status).toBe(200);
    expect(admitToolCall).toHaveBeenCalledWith(db, 'grant', 'user');
    vi.mocked(dispatchTool).mockClear();
    vi.mocked(admitToolCall).mockRejectedValueOnce(
      new ApiError(429, 'Too many requests', { headers: { 'retry-after': '45' } }),
    );
    const refused = await read();
    expect(refused.status).toBe(429);
    expect((await rpc(refused)).error).toMatchObject({
      code: -32000,
      message: 'Too many requests; retry in 45 seconds',
    });
    expect(dispatchTool).not.toHaveBeenCalled();
  });
  it('bounds how many arguments it validates and how many problems it reports', async () => {
    const problem = async (args: Record<string, unknown>) => {
      const thrown: unknown = await realDispatch(
        db,
        { userId: 'user', grantId: 'grant', workspaceIds: [], tokenHash: 'hash' },
        'get_project_business_context',
        { project_id: '5f0c1f39-6a0e-4b52-9a53-0a4a7e0f0c11', ...args },
        'https://app.example.test',
      ).catch((error: unknown) => error);
      return (thrown as Error).message;
    };
    const wrong = await problem({ sections: Array.from({ length: 500 }, () => 0) });
    expect(wrong).toMatch(/^Invalid arguments: sections\.0: .*; and 490 more$/u);
    expect(wrong.length).toBeLessThan(4000);
    expect(await problem({ sections: Array.from({ length: 1000 }, () => 0) })).toBe(
      'Invalid arguments: more than 1000 values',
    );
  });
  it('answers a client with a long record in parts it can take', async () => {
    const id = '11111111-1111-4111-8111-111111111111';
    vi.mocked(dispatchTool).mockImplementationOnce(
      (_db, _principal, _name, _input, site, maxBytes) =>
        Promise.resolve(
          retrievalDocument({
            kind: 'site_page',
            id,
            part: 0,
            record: { text: 'word '.repeat(40_000) },
            title: 'Page',
            projectId: id,
            observedAt: null,
            origin: site,
            maxBytes,
          }),
        ),
    );
    const { result } = await rpc(
      await app().request(
        'https://protocol.example.test/mcp',
        request('tools/call', { name: 'fetch', arguments: { id: `citeladder://site_page/${id}` } }),
      ),
    );
    expect(result.structuredContent).toMatchObject({ metadata: { complete: false, part: 0 } });
    const size = JSON.stringify(result.structuredContent).length;
    expect(size).toBeGreaterThan(30_000);
    expect(size).toBeLessThanOrEqual(64_000);
  });
  it('refuses a search longer than any prompt or brand', async () => {
    await expect(
      realDispatch(
        db,
        { userId: 'user', grantId: 'grant', workspaceIds: [], tokenHash: 'hash' },
        'search',
        { query: 'x'.repeat(513) },
        'https://app.example.test',
      ),
    ).rejects.toThrow('query: Too big');
  });
  it('lists only read tools, none naming a change kind, and refuses a change tool', async () => {
    const list = async () =>
      (await rpc(await app().request('https://protocol.example.test/mcp', request('tools/list'))))
        .result.tools as { name: string; annotations: Record<string, unknown> }[];
    const readOnly = await list();
    expect(readOnly.some((tool) => tool.name === 'confirm_change')).toBe(false);
    expect(readOnly.some((tool) => tool.name === 'list_projects')).toBe(true);
    expect(readOnly.find((tool) => tool.name === 'list_projects')?.annotations).toEqual({
      title: 'List CiteLadder projects',
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
    const refused = await rpc(
      await app().request(
        'https://protocol.example.test/mcp',
        request('tools/call', { name: 'confirm_change', arguments: { confirmation_token: 'x' } }),
      ),
    );
    expect(refused.error.code).toBe(-32602);
  });
  it('serves legacy initialize and independently accepts modern per-request discovery and tools', async () => {
    const service = app();
    const initialized = await service.request(
      'https://protocol.example.test/mcp',
      request('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'test', version: '1' },
      }),
    );
    expect((await rpc(initialized)).result.protocolVersion).toBe('2025-11-25');
    for (const [asked, answered] of [
      ['2025-06-18', '2025-06-18'],
      ['2024-11-05', '2025-11-25'],
    ]) {
      const older = await service.request(
        'https://protocol.example.test/mcp',
        request('initialize', { protocolVersion: asked, capabilities: {} }),
      );
      expect((await rpc(older)).result.protocolVersion).toBe(answered);
    }
    const olderList = await service.request(
      'https://protocol.example.test/mcp',
      request('tools/list', {}, false, { 'mcp-protocol-version': '2025-06-18' }),
    );
    expect((await rpc(olderList)).result.tools).toHaveLength(40);
    const discovery = await service.request(
      'https://protocol.example.test/mcp',
      request('server/discover', {}, true),
    );
    expect((await rpc(discovery)).result).toMatchObject({
      resultType: 'complete',
      ttlMs: 3_600_000,
      cacheScope: 'public',
      supportedVersions: ['2026-07-28', '2025-11-25', '2025-06-18'],
      _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'citeladder', title: 'CiteLadder' } },
    });
    const called = await service.request(
      'https://protocol.example.test/mcp',
      request('tools/call', { name: 'list_projects', arguments: {} }, true),
    );
    expect((await rpc(called)).result).toMatchObject({
      resultType: 'complete',
      isError: false,
      structuredContent: { projects: [{ id: 'project' }] },
    });
    expect(dispatchTool).toHaveBeenCalledWith(
      db,
      expect.objectContaining({ tokenHash: 'hash' }),
      'list_projects',
      {},
      'https://app.example.test',
      expect.any(Number),
    );
  });
  it('rejects mismatched or missing modern request headers and unsupported versions before tool dispatch', async () => {
    const service = app();
    const mismatches: Record<string, string>[] = [
      { 'mcp-method': 'tools/list' },
      { 'mcp-name': 'fetch' },
      { 'mcp-protocol-version': '2025-11-25' },
    ];
    for (const headers of mismatches) {
      const response = await service.request(
        'https://protocol.example.test/mcp',
        request('tools/call', { name: 'list_projects' }, true, headers),
      );
      expect(response.status).toBe(400);
      expect((await rpc(response)).error.code).toBe(-32020);
    }
    const unsupported = await service.request(
      'https://protocol.example.test/mcp',
      request('tools/list', {}, false, { 'mcp-protocol-version': '2099-01-01' }),
    );
    expect((await rpc(unsupported)).error).toMatchObject({
      code: -32022,
      data: { supported: ['2026-07-28', '2025-11-25', '2025-06-18'] },
    });
    expect(dispatchTool).not.toHaveBeenCalled();
    const reverse = request('tools/call', { name: 'list_projects' }, true);
    const message = JSON.parse(reverse.body);
    message.params._meta['io.modelcontextprotocol/protocolVersion'] = '2025-11-25';
    reverse.body = JSON.stringify(message);
    expect((await service.request('https://protocol.example.test/mcp', reverse)).status).toBe(400);
    const staleHeader = await service.request(
      'https://protocol.example.test/mcp',
      request(
        'tools/list',
        { _meta: { 'io.modelcontextprotocol/protocolVersion': '2025-11-25' } },
        false,
        { 'mcp-protocol-version': '1999-01-01' },
      ),
    );
    expect((await rpc(staleHeader)).error).toMatchObject({ code: -32022 });
    expect(dispatchTool).not.toHaveBeenCalled();
  });
  it.each([
    ['a non-2.0 version', { jsonrpc: '1.0', id: 1, method: 'tools/list' }, [400, -32600]],
    ['a missing method', { jsonrpc: '2.0', id: 1 }, [400, -32600]],
    ['a null id', { jsonrpc: '2.0', id: null, method: 'tools/list' }, [400, -32600]],
    ['a fractional id', { jsonrpc: '2.0', id: 1.5, method: 'tools/list' }, [400, -32600]],
    ['an unsafe integer id', { jsonrpc: '2.0', id: 2 ** 53, method: 'tools/list' }, [400, -32600]],
    ['array params', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: [] }, [400, -32600]],
    [
      'array tool arguments',
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'x', arguments: [] } },
      [200, -32602],
    ],
    [
      'a numeric tool name',
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 7 } },
      [200, -32602],
    ],
    [
      'a resource it does not serve',
      { jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: 'ui://other/page' } },
      [200, -32602],
    ],
    ['a method it does not have', { jsonrpc: '2.0', id: 1, method: 'tasks/list' }, [200, -32601]],
    [
      'a prompt project that is not a UUID',
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'prompts/get',
        params: { name: 'business_health_review', arguments: { project_id: 'nope' } },
      },
      [200, -32602],
    ],
  ])(
    'refuses %s: a malformed message with 400, a readable one with 200',
    async (_case, body, refusal) => {
      const base = request('tools/list');
      const response = await app().request('https://protocol.example.test/mcp', {
        ...base,
        body: JSON.stringify(body),
      });
      expect([response.status, (await rpc(response)).error.code]).toEqual(refusal);
      expect(dispatchTool).not.toHaveBeenCalled();
    },
  );
  it('accepts a valid prompt and refuses modern calls whose client metadata is malformed', async () => {
    const service = app();
    const project = '0b6f5c3e-8a43-4c2e-9d55-6a3f2f7c1e10';
    const prompt = await service.request(
      'https://protocol.example.test/mcp',
      request('prompts/get', {
        name: 'business_health_review',
        arguments: { project_id: project },
      }),
    );
    expect(JSON.stringify((await rpc(prompt)).result)).toContain(`Review project ${project}`);
    const unnamed = request('tools/list', {}, true);
    const bare = JSON.parse(unnamed.body);
    delete bare.params._meta['io.modelcontextprotocol/clientInfo'];
    unnamed.body = JSON.stringify(bare);
    const listed = await service.request('https://protocol.example.test/mcp', unnamed);
    expect((await rpc(listed)).result.tools).toHaveLength(40);
    const malformed = request('tools/list', {}, true);
    const message = JSON.parse(malformed.body);
    message.params._meta['io.modelcontextprotocol/clientInfo'] = { name: 'test', version: 1 };
    malformed.body = JSON.stringify(message);
    const response = await service.request('https://protocol.example.test/mcp', malformed);
    expect([response.status, (await rpc(response)).error.code]).toEqual([400, -32602]);
  });
  it('revalidates bearer admission on each request', async () => {
    const service = app();
    expect(
      (await service.request('https://protocol.example.test/mcp', request('tools/list'))).status,
    ).toBe(200);
    vi.mocked(authenticateMcp).mockResolvedValueOnce(null);
    const denied = await service.request(
      'https://protocol.example.test/mcp',
      request('tools/list'),
    );
    expect(denied.status).toBe(401);
    expect(denied.headers.get('www-authenticate')).toBe('Bearer realm="citeladder"');
  });
  it('refuses a browser request from another origin and admits its own', async () => {
    const service = app();
    const from = (origin: string) =>
      service.request(
        'https://protocol.example.test/mcp',
        request('tools/list', {}, false, { origin }),
      );
    expect((await from('https://evil.example.test')).status).toBe(403);
    expect((await from('https://someone@protocol.example.test')).status).toBe(403);
    expect((await from('https://protocol.example.test')).status).toBe(200);
  });
  it('rejects declared and streamed oversized bodies before bearer or tool handling', async () => {
    const service = app();
    const declared = await service.request(
      'https://protocol.example.test/mcp',
      request('tools/list', {}, false, { 'content-length': '3000000' }),
    );
    expect(declared.status).toBe(413);
    const streamed = await service.request('https://protocol.example.test/mcp', {
      method: 'POST',
      body: 'x'.repeat(3_000_000),
    });
    expect(streamed.status).toBe(413);
    expect(authenticateMcp).not.toHaveBeenCalled();
  });
  it('keeps MCP absent without MCP_TOKEN and unrelated routes healthy', async () => {
    vi.stubEnv('MCP_TOKEN', '');
    const service = app();
    expect(
      (await service.request('https://protocol.example.test/mcp', request('tools/list'))).status,
    ).toBe(404);
    expect((await service.request('/health')).status).toBe(200);
  });
  it('hides server failures but returns a caller mistake as a tool error the model can correct', async () => {
    vi.mocked(dispatchTool).mockRejectedValueOnce(new Error('postgres password secret'));
    const failed = await app().request(
      'https://protocol.example.test/mcp',
      request('tools/call', { name: 'list_projects' }),
    );
    expect((await rpc(failed)).result).toEqual({
      content: [
        {
          type: 'text',
          text: 'CiteLadder could not complete list_projects right now. Try again in a minute.',
        },
      ],
      isError: true,
    });
    vi.mocked(dispatchTool).mockRejectedValueOnce(new ApiError(422, 'Unknown sort: volume'));
    const owner = await app().request(
      'https://protocol.example.test/mcp',
      request('tools/call', { name: 'read_performance' }),
    );
    expect((await rpc(owner)).result).toEqual({
      content: [{ type: 'text', text: 'Unknown sort: volume' }],
      isError: true,
    });
    vi.mocked(dispatchTool).mockImplementationOnce(realDispatch);
    const invalid = await app().request(
      'https://protocol.example.test/mcp',
      request('tools/call', { name: 'read_actions', arguments: { project_id: 'x', limit: 0 } }),
    );
    const problem = (await rpc(invalid)).result as {
      content: { text: string }[];
      isError: boolean;
    };
    expect(problem.isError).toBe(true);
    expect(problem.content[0]!.text).toMatch(/project_id/);
    expect(problem.content[0]!.text).toMatch(/limit/);
    for (const [modern, status] of [
      [false, 200],
      [true, 400],
    ] as const) {
      const unknown = await app().request(
        'https://protocol.example.test/mcp',
        request('tools/call', { name: 'open_analytics', arguments: {} }, modern),
      );
      expect([unknown.status, (await rpc(unknown)).error]).toEqual([
        status,
        {
          code: -32602,
          message: 'Unknown tool: open_analytics. Call tools/list for the current tools.',
        },
      ]);
    }
    await app().request(
      'https://protocol.example.test/mcp',
      request('tools/call', { name: 'list_projects', arguments: null }),
    );
    expect(dispatchTool).toHaveBeenLastCalledWith(
      db,
      expect.anything(),
      'list_projects',
      {},
      'https://app.example.test',
      expect.any(Number),
    );
  });
});
