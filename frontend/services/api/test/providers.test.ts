import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import {
  createConnection,
  getConnection,
  listConnections,
  updateConnection,
  deleteConnection,
  approvedEndpoint,
} from '../src/providers/connections.ts';
import { createSecretCipher } from '../src/integrations/fernet.ts';
import { providerSettings } from '../src/providers/config.ts';
import { createConnectionInput, updateConnectionInput } from '../src/providers/inputs.ts';
import { probeConnection } from '../src/providers/probes.ts';
import { connectionStates } from '../src/providers/states.ts';
import {
  TEST_SESSION_COOKIE,
  Fixtures,
  sessionToken,
  testConfig,
  testDatabase,
} from './support.ts';

const config = testConfig();
const db = testDatabase(config);
const fixtures = new Fixtures(db);
const settings = providerSettings({});
const key = 'provider-tests-encryption-key';
let actor: string;
let workspace: string;
let token: string;
beforeAll(async () => {
  actor = await fixtures.user();
  workspace = await fixtures.ownedWorkspace(actor);
  token = await sessionToken({ sub: actor, ver: 0 });
});
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});
const create = (input: Record<string, unknown> = {}) =>
  createConnection(
    db,
    workspace,
    actor,
    createConnectionInput.parse({
      transport_provider: 'openai',
      api_key: 'test-key',
      routes: [{ logical_engine: 'chatgpt' }],
      ...input,
    }),
    key,
    settings,
  );

describe('provider credential custody', () => {
  it('normalizes trailing separators without widening the approved destination', () => {
    const separators = '/'.repeat(20_000);
    const endpoint = settings.endpoints.dataforseo;
    expect(approvedEndpoint('dataforseo', ` ${endpoint}${separators} `, settings)).toBe(endpoint);
    expect(() =>
      approvedEndpoint('dataforseo', `${endpoint}/other${separators}`, settings),
    ).toThrow('Provider endpoint is not approved');
  });
  it('refuses unsafe destinations and incomplete or mixed credential shapes before storing anything', async () => {
    for (const input of [
      { transport_provider: 'dataforseo', api_key: 'key' },
      { transport_provider: 'dataforseo', api_login: 'user' },
      { transport_provider: 'openai', api_login: 'user', api_password: 'password' },
      { transport_provider: 'openai' },
      { transport_provider: 'openai', api_key: 'key', base_url: 'http://private.example.test' },
    ])
      expect(createConnectionInput.safeParse(input).success).toBe(false);
    expect(updateConnectionInput.safeParse({ api_login: 'user' }).success).toBe(false);
    await expect(create({ base_url: 'https://attacker.example.test/v1' })).rejects.toMatchObject({
      status: 400,
    });
    await expect(create({ routes: [{ logical_engine: 'claude' }] })).rejects.toMatchObject({
      status: 400,
    });
  });

  it('preserves credentials on omitted updates and makes successful verification stale after rotation', async () => {
    const response = await create();
    const original = await getConnection(db, workspace, response.id);
    await probeConnection(db, workspace, response.id, key, settings, async () => ({
      status: 200,
      body: { output: [{ content: [{ type: 'output_text', text: 'ok' }] }] },
    }));
    await updateConnection(
      db,
      workspace,
      actor,
      response.id,
      updateConnectionInput.parse({ label: 'New label' }),
      key,
      settings,
    );
    expect((await getConnection(db, workspace, response.id)).api_key_encrypted).toBe(
      original.api_key_encrypted,
    );
    await updateConnection(
      db,
      workspace,
      actor,
      response.id,
      updateConnectionInput.parse({ api_key: 'fresh-key' }),
      key,
      settings,
    );
    expect((await getConnection(db, workspace, response.id)).last_tested_at).toBeNull();
    await expect(
      updateConnection(
        db,
        workspace,
        actor,
        response.id,
        updateConnectionInput.parse({ api_login: 'user', api_password: 'password' }),
        key,
        settings,
      ),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('stores only encrypted credentials, preserves disabled capabilities when routes are set again, and isolates workspaces', async () => {
    const response = await create({
      transport_provider: 'dataforseo',
      api_key: '',
      api_login: 'account@example.test',
      api_password: 'test-password',
      routes: [],
    });
    const row = await getConnection(db, workspace, response.id);
    expect(JSON.parse(createSecretCipher(key).decrypt(row.api_key_encrypted))).toEqual({
      login: 'account@example.test',
      password: 'test-password',
    });
    await db
      .updateTable('provider_routes')
      .set({ active: false, deactivation_reason: 'disabled' })
      .where('connection_id', '=', response.id)
      .where('logical_engine', '=', 'chatgpt_search')
      .execute();
    await db
      .deleteFrom('provider_routes')
      .where('connection_id', '=', response.id)
      .where('logical_engine', '=', 'gemini_consumer')
      .execute();
    const setRoutes = (owner: string) =>
      updateConnection(
        db,
        owner,
        actor,
        response.id,
        updateConnectionInput.parse({ routes: [] }),
        key,
        settings,
      );
    const updated = await setRoutes(workspace);
    expect(updated.routes.find((route) => route.logical_engine === 'chatgpt_search')?.active).toBe(
      false,
    );
    expect(updated.routes.some((route) => route.logical_engine === 'gemini_consumer')).toBe(true);
    expect((await getConnection(db, workspace, response.id)).api_key_encrypted).toBe(
      row.api_key_encrypted,
    );
    const stranger = await fixtures.ownedWorkspace(await fixtures.user());
    await expect(setRoutes(stranger)).rejects.toThrow('Provider connection not found');
    await expect(
      updateConnection(
        db,
        workspace,
        actor,
        response.id,
        updateConnectionInput.parse({ api_key: 'wrong-shape' }),
        key,
        settings,
      ),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('commits probe I/O outside locks and prevents a rotated credential from becoming verified', async () => {
    const response = await create();
    const result = await probeConnection(
      db,
      workspace,
      response.id,
      key,
      settings,
      async (request) => {
        expect(request.body).toMatchObject({ input: expect.any(String), store: false });
        expect(request.body).not.toHaveProperty('tools');
        await updateConnection(
          db,
          workspace,
          actor,
          response.id,
          updateConnectionInput.parse({ api_key: 'rotated-key' }),
          key,
          settings,
        );
        return {
          status: 200,
          body: { output: [{ content: [{ type: 'output_text', text: 'ok' }] }] },
        };
      },
    );
    expect(result).toMatchObject({ status: 'failed', error_code: 'revision_changed' });
    expect((await getConnection(db, workspace, response.id)).last_test_status).toBe('');
    const receipt = await db
      .selectFrom('provider_connection_tests')
      .select('error_code')
      .where('connection_id', '=', response.id)
      .executeTakeFirstOrThrow();
    expect(receipt.error_code).toBe('revision_changed');
  });

  it('classifies an unreadable credential as authentication failure before sending a probe', async () => {
    const row = await create();
    let calls = 0;
    const result = await probeConnection(
      db,
      workspace,
      row.id,
      'different-test-key',
      settings,
      async () => {
        calls++;
        throw new Error('Unexpected probe');
      },
    );
    expect(result).toMatchObject({ status: 'failed', error_code: 'auth_failure' });
    expect(calls).toBe(0);
  });
  it.each([
    { code: 'insufficient_quota', expected: 'provider_account_unavailable' },
    { code: 'rate_limit_exceeded', expected: 'rate_limit' },
  ])('classifies a 429 $code test reply as $expected', async ({ code, expected }) => {
    const row = await create();
    const result = await probeConnection(db, workspace, row.id, key, settings, async () => ({
      status: 429,
      body: { error: { type: code, code, message: 'Quota or rate limit.' } },
    }));
    expect(result).toMatchObject({ status: 'failed', error_code: expected });
  });
  it.each([
    [40100, 'auth_failure'],
    [40202, 'rate_limit'],
    [50000, 'server_error'],
  ])('DataForSEO tests liveness for free and reads body code %i as %s', async (code, expected) => {
    const row = await create({
      transport_provider: 'dataforseo',
      api_key: '',
      api_login: 'u@example.test',
      api_password: 'test-password',
      routes: [],
    });
    const result = await probeConnection(db, workspace, row.id, key, settings, async (request) => {
      expect(request.url).toBe('https://api.dataforseo.com/v3/appendix/user_data');
      expect(request.body).toBeUndefined();
      return { status: 200, body: { status_code: code, status_message: 'raw-secret-echo' } };
    });
    expect(result).toMatchObject({ status: 'failed', error_code: expected });
    expect(result.detail).not.toContain('raw-secret-echo');
  });

  it('cloro tests the key on the free credit balance and reads an empty balance as out of credit', async () => {
    const row = await create({
      transport_provider: 'cloro',
      api_key: 'cloro-test-key',
      routes: [{ logical_engine: 'meta_ai' }, { logical_engine: 'bing_ai_mode' }],
    });
    const sent: { url: string; authorization: string | undefined; body: unknown }[] = [];
    const probe = (remaining: number) =>
      probeConnection(db, workspace, row.id, key, settings, async (request) => {
        sent.push({
          url: request.url,
          authorization: request.headers.authorization,
          body: request.body,
        });
        return { status: 200, body: { remaining, perCycle: null, cycleResetsAt: null } };
      });
    expect(await probe(120)).toMatchObject({ status: 'ok', transport_provider: 'cloro' });
    expect(await probe(0)).toMatchObject({
      status: 'failed',
      error_code: 'provider_account_unavailable',
    });
    expect(sent[0]).toEqual({
      url: 'https://api.cloro.dev/v1/credits',
      authorization: 'Bearer cloro-test-key',
      body: undefined,
    });
  });

  it.each([
    'not-json',
    JSON.stringify({ login: '', password: 'fixture' }),
    JSON.stringify({ login: 'fixture', password: '' }),
  ])('rejects malformed stored DataForSEO credentials without network I/O (%s)', async (secret) => {
    const row = await create({
      transport_provider: 'dataforseo',
      api_key: '',
      api_login: 'fixture',
      api_password: 'fixture',
      routes: [],
    });
    await db
      .updateTable('provider_connections')
      .set({ api_key_encrypted: createSecretCipher(key).encrypt(secret) })
      .where('id', '=', row.id)
      .execute();
    let calls = 0;
    const result = await probeConnection(db, workspace, row.id, key, settings, async () => {
      calls++;
      throw new Error('Unexpected provider call');
    });
    expect(result).toMatchObject({ status: 'failed', error_code: 'parse_error' });
    expect(calls).toBe(0);
  });

  it('keeps never-probed, connected and paused states distinct without I/O', async () => {
    const w = await fixtures.ownedWorkspace(await fixtures.user());
    const id = (
      await createConnection(
        db,
        w,
        actor,
        createConnectionInput.parse({
          transport_provider: 'anthropic',
          api_key: 'test-key',
          routes: [{ logical_engine: 'claude' }],
        }),
        key,
        settings,
      )
    ).id;
    const state = async () =>
      (await connectionStates(db, w)).providers.find((entry) => entry.key === 'claude');
    expect((await state())?.state).toBe('missing');
    await probeConnection(db, w, id, key, settings, async () => ({
      status: 200,
      body: { content: [{ type: 'text', text: 'ok' }] },
    }));
    expect((await state())?.state).toBe('connected');
    await db
      .updateTable('provider_connections')
      .set({ paused_at: new Date(), pause_until: null, pause_reason: 'auth_failure' })
      .where('id', '=', id)
      .execute();
    expect(await state()).toMatchObject({
      state: 'failed',
      safe_reason: 'auth_failure',
      pause: { until: null },
    });
    await probeConnection(db, w, id, key, settings, async () => ({
      status: 200,
      body: { content: [{ type: 'text', text: 'ok' }] },
    }));
    expect(await state()).toMatchObject({ state: 'connected', safe_reason: null, pause: null });
  });

  it('publishes every routed engine with its label, display order and surface kind', async () => {
    const response = await createApp(config, db).request('/api/v1/provider-catalog');
    const body = (await response.json()) as {
      engines: { logical_engine: string; label: string; routes: { surface_kind: string }[] }[];
    };
    expect(
      body.engines.map((engine) => [
        engine.logical_engine,
        engine.label,
        engine.routes[0]?.surface_kind,
      ]),
    ).toEqual([
      ['chatgpt_search', 'ChatGPT Search', 'llm_scraper'],
      ['gemini_consumer', 'Gemini', 'llm_scraper'],
      ['chatgpt_full_cloro', 'ChatGPT full', 'llm'],
      ['chatgpt_search_cloro', 'ChatGPT web search', 'llm'],
      ['google_ai_overview_cloro', 'Google AI Overview', 'llm'],
      ['google_ai_mode_cloro', 'Google AI Mode', 'llm'],
      ['gemini_cloro', 'Gemini', 'llm'],
      ['bing_ai_mode', 'Bing AI Mode', 'llm'],
      ['meta_ai', 'Meta AI', 'llm'],
      ['chatgpt', 'ChatGPT API', 'llm'],
      ['gemini', 'Gemini API', 'llm'],
      ['claude', 'Claude API', 'llm'],
      ['perplexity', 'Perplexity', 'llm'],
      ['grok', 'Grok API', 'llm'],
      ['google_ai_overview', 'Google AI Overview', 'search_ai'],
      ['google_ai_mode', 'Google AI Mode', 'search_ai'],
    ]);
  });
  it('enforces credential administration at the HTTP boundary', async () => {
    const app = createApp(config, db);
    const request = (session: string, method: string, path = '/api/v1/provider-connections') =>
      app.request(path, {
        method,
        headers: {
          cookie: `${TEST_SESSION_COOKIE}=${session}`,
          'x-workspace-id': workspace,
          'content-type': 'application/json',
        },
        ...(method === 'POST'
          ? { body: JSON.stringify({ transport_provider: 'openai', api_key: 'test-key' }) }
          : {}),
      });
    for (const [role, permitted] of [
      ['owner', true],
      ['admin', true],
      ['member', false],
      ['viewer', false],
    ] as const) {
      const user = role === 'owner' ? actor : await fixtures.user();
      if (role !== 'owner') await fixtures.member(workspace, user, role);
      const roleToken = await sessionToken({ sub: user, ver: 0 });
      expect((await request(roleToken, 'POST')).status).toBe(permitted ? 201 : 403);
      expect((await request(roleToken, 'GET')).status).toBe(200);
    }
    const foreign = await createConnection(
      db,
      await fixtures.ownedWorkspace(await fixtures.user()),
      actor,
      createConnectionInput.parse({ transport_provider: 'openai', api_key: 'test-key' }),
      key,
      settings,
    );
    expect(
      (await request(token, 'DELETE', `/api/v1/provider-connections/${foreign.id}`)).status,
    ).toBe(404);
  });

  it('bounds a credential and the connections one workspace holds, and lists them without secrets', async () => {
    const holder = await fixtures.ownedWorkspace(await fixtures.user());
    const input = { transport_provider: 'openai', routes: [{ logical_engine: 'chatgpt' }] };
    expect(createConnectionInput.safeParse({ ...input, api_key: 'k'.repeat(4096) }).success).toBe(
      true,
    );
    expect(createConnectionInput.safeParse({ ...input, api_key: 'k'.repeat(4097) }).success).toBe(
      false,
    );
    expect(updateConnectionInput.safeParse({ api_key: 'k'.repeat(4097) }).success).toBe(false);
    const add = () =>
      createConnection(
        db,
        holder,
        actor,
        createConnectionInput.parse({ ...input, api_key: 'test-key' }),
        key,
        settings,
      );
    const first = await add();
    const template = await getConnection(db, holder, first.id);
    await db
      .insertInto('provider_connections')
      .values(Array.from({ length: 98 }, () => ({ ...template, id: randomUUID() })))
      .execute();
    const last = await add();
    await expect(add()).rejects.toMatchObject({ status: 409 });
    const listed = await listConnections(db, holder);
    expect(listed).toHaveLength(100);
    expect(listed[0]).toMatchObject({
      id: last.id,
      api_key_set: true,
      routes: [{ logical_engine: 'chatgpt', transport_provider: 'openai' }],
    });
    expect(JSON.stringify(listed)).not.toContain(template.api_key_encrypted);
  });

  it('deletes capacity buckets in the same transaction as the connection', async () => {
    for (let index = 0; index < 2; index++) {
      const row = await create();
      const now = new Date();
      await db
        .insertInto('provider_capacity_buckets')
        .values({
          id: randomUUID(),
          connection_id: row.id,
          pool_kind: 'connection',
          transport_provider: 'openai',
          capacity: '1',
          tokens: '1',
          refill_tokens_per_second: '0',
          refilled_at: now,
          blocked_until: null,
          policy_version: 'test',
          created_at: now,
          updated_at: now,
        })
        .execute();
      await deleteConnection(db, workspace, actor, row.id);
      await expect(getConnection(db, workspace, row.id)).rejects.toMatchObject({ status: 404 });
    }
  });
});
