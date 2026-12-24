import { randomUUID } from 'node:crypto';
import { afterAll, beforeEach, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { recordingMeter } from './meter-fixtures.ts';
import { competitorDiscovery, enqueueDiscoveries } from '../src/commerce/discovery.ts';
import { competitorSearch, type CompetitorSearch } from '../src/commerce/discovery-provider.ts';
import { discoveryQuery } from '../src/commerce/discovery-validation.ts';
import { policy } from '../src/config.ts';
import { loadWorkerSettings } from '../src/config/analytics.ts';
import { importCatalog } from './commerce-support.ts';
import { setLogSink } from '../src/logging.ts';
import type { WebsiteFetcher } from '../src/safe-fetch.ts';
import { nimbleSettings } from '../src/web-evidence/nimble-client.ts';
import { AnalyticsWorker } from '../src/workers/analytics-worker.ts';
import { ANALYTICS_LANE, TaskQueue } from '../src/queue/task-queue.ts';
import { recoverAnalyticsLeases } from '../src/queue/analytics-recovery.ts';
import { testDatabase, holdClock } from './support.ts';
import { VisibilityFixtures, type Tenant } from './visibility-fixtures.ts';

const db = testDatabase(),
  fixtures = new VisibilityFixtures(db),
  settings = loadWorkerSettings({});
let t: Tenant, target: { kind: 'product'; id: string };
const tenants: Tenant[] = [];
beforeEach(async () => {
  for (const tenant of tenants)
    await db.deleteFrom('analytics_tasks').where('workspace_id', '=', tenant.workspaceId).execute();
  t = await fixtures.tenant();
  tenants.push(t);
  queued = [];
  await db
    .updateTable('projects')
    .set({ website_url: 'https://owned.example/' })
    .where('id', '=', t.projectId)
    .execute();
  await importCatalog(
    db,
    scope(),
    'link,title,price,brand\nhttps://owned.example/products/tool,Kitchen tool,40,Acme\n',
  );
  await db
    .deleteFrom('analytics_tasks')
    .where('workspace_id', '=', t.workspaceId)
    .where('task_kind', '=', 'opportunity_refresh')
    .execute();
  const product = await db
    .selectFrom('commerce_products')
    .select('id')
    .where('project_id', '=', t.projectId)
    .executeTakeFirstOrThrow();
  target = { kind: 'product', id: product.id };
});
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});
const scope = () => ({ workspaceId: t.workspaceId, projectId: t.projectId });
const attempts = () =>
  db
    .selectFrom('commerce_competitor_attempts')
    .selectAll()
    .where('workspace_id', '=', t.workspaceId)
    .orderBy('attempt_number')
    .execute();
const candidates = () =>
  db
    .selectFrom('commerce_competitor_candidates')
    .selectAll()
    .where('workspace_id', '=', t.workspaceId)
    .execute();
const queueTask = (id: string) =>
  db.selectFrom('analytics_tasks').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
let queued: string[] = [];
const enqueueTargets = async (targets: Parameters<typeof enqueueDiscoveries>[2]['targets']) => {
  const { task_ids } = await enqueueDiscoveries(db, scope(), { targets });
  queued.push(...task_ids);
  return task_ids;
};
const enqueue = async () => (await enqueueTargets([target]))[0]!;
const worker = (search: CompetitorSearch, fetcher?: WebsiteFetcher) =>
  new AnalyticsWorker(db, settings, {
    owner: 'discovery-test',
    taskScope: { workspaceId: t.workspaceId, taskIds: [...queued] },
    executors: { commerce_competitor_discovery: competitorDiscovery({ search, fetcher }) },
  });
const productHtml = `<html><head><title>Merchant tool</title></head><body><main><h1>Merchant tool</h1><p>$40.00</p><button>Add to cart</button><script type="application/ld+json">{"@type":"Product","name":"Merchant tool","sku":"T1","offers":{"@type":"Offer","price":"40","priceCurrency":"USD"}}</script></main></body></html>`;
const fetcher: WebsiteFetcher = async (url) => ({
  url,
  status: 200,
  contentType: url.endsWith('/robots.txt') ? 'text/plain' : 'text/html',
  body: Buffer.from(url.endsWith('/robots.txt') ? 'User-agent: *\nAllow: /\n' : productHtml),
});
const { meter } = recordingMeter();
const successful: CompetitorSearch = async () => ({
  status: 'succeeded',
  errorCode: '',
  retry: false,
  results: [
    {
      url: 'https://merchant.example/products/tool',
      title: 'Merchant tool',
      content: 'Search evidence',
    },
  ],
});

it('bounds daily competitor discovery targets per workspace before queueing work', async () => {
  holdClock();
  vi.stubEnv('ABUSE_COMMERCE_DISCOVERIES_PER_WORKSPACE_DAILY', '2');
  try {
    await enqueueDiscoveries(db, scope(), { targets: [target, target] });
    await enqueue();
    await expect(enqueueDiscoveries(db, scope(), { targets: [target] })).rejects.toMatchObject({
      status: 429,
    });
    const queued = await db
      .selectFrom('analytics_tasks')
      .select('id')
      .where('workspace_id', '=', t.workspaceId)
      .where('task_kind', '=', 'commerce_competitor_discovery')
      .execute();
    expect(queued).toHaveLength(2);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('stores results whose text is cut inside a character or carries unpaired characters', async () => {
  const search: CompetitorSearch = async () => ({
    ...(await successful('', '', meter)),
    results: [
      {
        url: 'https://merchant.example/products/tool',
        title: 'Merchant tool \ud83d',
        content: `${'a'.repeat(policy.commerce.discovery.snippet_chars - 1)}\u{1f600} tail`,
      },
    ],
  });
  await enqueue();
  await worker(search, fetcher).runOnce();
  expect((await candidates())[0]).toMatchObject({ product_name: 'Merchant tool \ufffd' });
  expect((await attempts())[0]).toMatchObject({ status: 'succeeded' });
});

it('validates real page facts, preserves every verdict and source attempt, and never overrides approval', async () => {
  const search: CompetitorSearch = async () => ({
    ...(await successful('', '', meter)),
    results: [
      { url: 'https://owned.example/products/tool', title: 'Owned', content: '' },
      { url: 'https://amazon.com/products/tool', title: 'Marketplace', content: '' },
      { url: 'https://publisher.example/tool', title: '5 best tools', content: '' },
      {
        url: 'https://merchant.example/products/tool?utm_source=test',
        title: 'Merchant tool',
        content: 'Search evidence',
        source_id: 'source-merchant',
        processing_version: 'search-processing-2',
        provider: 'keenable',
      },
      { url: 'https://merchant.example/products/tool', title: 'Duplicate', content: '' },
      { url: 'https://broken.example/products/tool', title: 'Broken', content: '' },
    ],
  });
  const pages: string[] = [];
  const acquire: WebsiteFetcher = async (url, options) => {
    pages.push(url);
    if (url.includes('broken.')) throw new Error('Unavailable');
    return fetcher(url, options);
  };
  const id = await enqueue();
  await worker(search, acquire).runOnce();
  expect(await queueTask(id)).toMatchObject({ status: 'succeeded', attempt_count: 1 });
  const [attempt] = await attempts();
  expect(attempt!.result_payload).toMatchObject([
    { validation_outcome: 'excluded_owned_domain' },
    { validation_outcome: 'excluded_marketplace' },
    { validation_outcome: 'excluded_editorial' },
    {
      validation_outcome: 'accepted',
      source_id: 'source-merchant',
      processing_version: 'search-processing-2',
    },
    { validation_outcome: 'excluded_duplicate' },
    { validation_outcome: 'excluded_unavailable' },
  ]);
  const [candidate] = await candidates();
  expect(candidate).toMatchObject({
    attempt_id: attempt!.id,
    state: 'pending',
    canonical_url: 'https://merchant.example/products/tool',
    evidence: {
      search_excerpt: 'Search evidence',
      source_id: 'source-merchant',
      processing_version: 'search-processing-2',
      extractor_version: policy.site_health.versions.extractor,
    },
  });
  expect(pages.some((url) => /owned\.|amazon\.|publisher\./u.test(url))).toBe(false);
  await db
    .updateTable('commerce_competitor_candidates')
    .set({ state: 'approved', decision_at: new Date() })
    .where('id', '=', candidate!.id)
    .execute();
  await enqueue();
  await worker(successful, fetcher).runOnce();
  expect(await candidates()).toHaveLength(1);
  expect((await candidates())[0]).toMatchObject({ state: 'approved', attempt_id: attempt!.id });
  expect(await attempts()).toHaveLength(2);
});

it('distinguishes unavailable providers from transient failures and retries without rewriting attempts', async () => {
  const id = await enqueue();
  const unavailable = competitorSearch({});
  await worker(unavailable).runOnce();
  expect(await queueTask(id)).toMatchObject({
    status: 'failed',
    error_code: 'provider_unavailable',
    attempt_count: 1,
  });
  expect((await attempts())[0]).toMatchObject({
    status: 'unavailable',
    error_code: 'provider_unavailable',
  });
  const retry = await enqueue();
  await worker(async () => ({
    status: 'failed',
    errorCode: 'provider_failed',
    retry: true,
    results: [],
  })).runOnce();
  expect(await queueTask(retry)).toMatchObject({ status: 'retry_wait', attempt_count: 1 });
  await db
    .updateTable('analytics_tasks')
    .set({ available_at: new Date(0) })
    .where('id', '=', retry)
    .execute();
  await worker(successful, fetcher).runOnce();
  expect(await queueTask(retry)).toMatchObject({ status: 'succeeded', attempt_count: 2 });
  const retryAttempts = (await attempts()).filter((row) => row.task_id === retry);
  expect(retryAttempts.map((row) => [row.attempt_number, row.status])).toEqual([
    [1, 'failed'],
    [2, 'succeeded'],
  ]);
});

it('counts only verified survivors against accept slots and preserves the over-limit verdict', async () => {
  const search: CompetitorSearch = async () => ({
    ...(await successful('', '', meter)),
    results: [
      { url: 'https://broken.example/products/tool', title: 'Unavailable tool', content: '' },
      ...Array.from({ length: policy.commerce.discovery.result_limit + 1 }, (_, index) => ({
        url: `https://merchant-${index}.example/products/tool`,
        title: 'Merchant tool',
        content: '',
      })),
    ],
  });
  await enqueue();
  await worker(search, async (url, options) => {
    if (url.includes('broken.')) throw new Error('Unavailable');
    return fetcher(url, options);
  }).runOnce();
  expect((await attempts())[0]!.result_payload).toMatchObject([
    { validation_outcome: 'excluded_unavailable' },
    ...Array.from({ length: policy.commerce.discovery.result_limit }, () => ({
      validation_outcome: 'accepted',
    })),
    { validation_outcome: 'excluded_limit' },
  ]);
  expect(await candidates()).toHaveLength(policy.commerce.discovery.result_limit);
});

it.each(['before-search', 'during-search'])(
  'terminalizes a removed target %s without publishing or spending retries',
  async (phase) => {
    const id = await enqueue();
    const remove = () => db.deleteFrom('commerce_products').where('id', '=', target.id).execute();
    if (phase === 'before-search') await remove();
    let calls = 0;
    await worker(async (...args) => {
      calls++;
      await remove();
      return successful(...args);
    }, fetcher).runOnce();
    expect(await queueTask(id)).toMatchObject({
      status: 'failed',
      attempt_count: 1,
      error_code: policy.commerce.discovery.target_missing_error,
    });
    expect(calls).toBe(phase === 'before-search' ? 0 : 1);
    expect(await attempts()).toEqual([]);
    expect(await candidates()).toEqual([]);
  },
);

it('refuses an oversized valid Tavily envelope before parsing candidates', async () => {
  const search = competitorSearch({ TAVILY_API_KEY: 'fixture' }, async () =>
    Response.json({
      results: [],
      padding: 'x'.repeat(policy.commerce.discovery.response_max_bytes),
    }),
  );
  expect(await search('Tool', '', meter)).toMatchObject({
    status: 'unavailable',
    retry: true,
    results: [],
  });
});

it.each([
  ['a refused key', () => new Response('key text', { status: 401 }), 'auth_failure'],
  ['a spent quota', () => new Response('plan text', { status: 432 }), 'client_error'],
  ['a renamed field', () => Response.json({ results: [{ link: 'x' }] }), 'parse_error'],
])('reports %s as a failed search and logs its cause', async (_, reply, code) => {
  const records: Record<string, unknown>[] = [];
  const restore = setLogSink((line) => records.push(JSON.parse(line) as Record<string, unknown>));
  try {
    const search = competitorSearch({ TAVILY_API_KEY: 'fixture' }, async () => reply());
    expect(await search('Tool', '', meter)).toMatchObject({ status: 'unavailable', retry: true });
  } finally {
    setLogSink(restore);
  }
  expect(records.map((entry) => entry.error_code)).toEqual([code]);
});

it('retries a bot-blocked candidate once through the provider and verifies the returned page', async () => {
  const id = await enqueue();
  const walled: WebsiteFetcher = async (url, options) =>
    url.endsWith('/robots.txt')
      ? fetcher(url, options)
      : { url, status: 403, contentType: 'text/html', body: Buffer.from('Access denied') };
  const requested: string[] = [];
  const transport = vi.fn(async (url: unknown, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    if (path === '/v2/extract/batch') {
      const body = z
        .object({ inputs: z.array(z.object({ url: z.string() })) })
        .parse(JSON.parse(String(init?.body)));
      requested.push(...body.inputs.map((input) => input.url));
      return Response.json({
        batch_id: 'b1',
        batch_size: 1,
        tasks: [{ id: 't1', input: body.inputs[0] }],
      });
    }
    if (path === '/v2/batches/b1/progress') return Response.json({ completed: true });
    if (path === '/v2/batches/b1')
      return Response.json({ tasks: [{ id: 't1', state: 'success', status_code: 200 }] });
    return Response.json({
      url: 'https://merchant.example/products/tool',
      status: 'success',
      status_code: 200,
      data: { html: productHtml, headers: { 'content-type': 'text/html' } },
      metadata: { driver: 'vx10' },
    });
  });
  const provider = {
    transport,
    settings: { ...nimbleSettings({}), nimble_api_key: 'test-only', web_extract_poll_seconds: 0 },
  };
  await new AnalyticsWorker(db, settings, {
    owner: 'discovery-test',
    taskScope: { workspaceId: t.workspaceId, taskIds: [id] },
    executors: {
      commerce_competitor_discovery: competitorDiscovery({
        search: successful,
        fetcher: walled,
        provider,
      }),
    },
  }).runOnce();
  expect(requested).toEqual(['https://merchant.example/products/tool']);
  expect(await candidates()).toMatchObject([
    { canonical_url: 'https://merchant.example/products/tool' },
  ]);
});

it('preserves a completed evidence settlement when the interactive deadline expires', async () => {
  const id = await enqueue();
  const sibling = await enqueue();
  const controller = new AbortController();
  const discovery = competitorDiscovery({ search: successful, fetcher });
  const interactive = new AnalyticsWorker(db, settings, {
    taskScope: { workspaceId: t.workspaceId, taskIds: [id] },
    signal: controller.signal,
    executors: {
      commerce_competitor_discovery: async (task, context) => {
        const settlement = await discovery(task, context);
        controller.abort();
        return settlement;
      },
    },
  });
  await interactive.runOnce();
  expect(await queueTask(id)).toMatchObject({ status: 'succeeded', attempt_count: 1 });
  expect(await attempts()).toHaveLength(1);
  expect(await candidates()).toHaveLength(1);
  expect(await interactive.runOnce()).toBe(0);
  expect(await queueTask(sibling)).toMatchObject({ status: 'queued', attempt_count: 0 });
});

it('refuses unusable names before provider I/O and fences foreign targets', async () => {
  await db
    .updateTable('commerce_products')
    .set({ name: 'Tool | marketing title' })
    .where('id', '=', target.id)
    .execute();
  const id = await enqueue();
  let called = false;
  await worker(async (...args) => {
    called = true;
    return successful(...args);
  }).runOnce();
  expect(await queueTask(id)).toMatchObject({ status: 'failed', error_code: 'unusable_target' });
  expect(called).toBe(false);
  await db
    .updateTable('analytics_tasks')
    .set({
      status: 'queued',
      payload: JSON.stringify({
        target: { ...target, id: randomUUID() },
        target_context: { name: 'Tool' },
      }),
    })
    .where('id', '=', id)
    .execute();
  await worker(async (...args) => {
    called = true;
    return successful(...args);
  }).runOnce();
  expect(called).toBe(false);
  expect(await attempts()).toEqual([]);
});

it('discards publication after cancellation or reclaim even if the same owner is reused', async () => {
  for (const mode of ['cancel', 'reclaim'] as const) {
    const id = await enqueue();
    const search: CompetitorSearch = async () => {
      if (mode === 'cancel')
        await db
          .updateTable('analytics_tasks')
          .set({ status: 'cancelled' })
          .where('id', '=', id)
          .execute();
      else {
        await db
          .updateTable('analytics_tasks')
          .set({ lease_expires_at: new Date(0) })
          .where('id', '=', id)
          .execute();
        const own = { workspaceId: t.workspaceId, taskIds: [id] };
        expect(await recoverAnalyticsLeases(db, 10, own)).toBe(1);
        const queue = new TaskQueue(db, ANALYTICS_LANE, {
          leaseTtlSeconds: 120,
          now: () => new Date(Date.now() + 1000),
        });
        expect(
          await queue.claim({
            owner: 'discovery-test',
            kinds: ['commerce_competitor_discovery'],
            scope: own,
          }),
        ).toHaveLength(1);
        expect(await queue.markRunning(id, 'discovery-test', 0)).toBe(false);
        expect(await queue.markRunning(id, 'discovery-test', 1)).toBe(true);
        expect(await queue.heartbeat(id, 'discovery-test', t.workspaceId, 0)).toBe(false);
      }
      return successful('', '', meter);
    };
    await worker(search, fetcher).runOnce();
    expect(await queueTask(id)).toMatchObject({
      status: mode === 'cancel' ? 'cancelled' : 'running',
      attempt_count: mode === 'cancel' ? 0 : 1,
    });
    expect(await attempts()).toEqual([]);
    expect(await candidates()).toEqual([]);
  }
});

it('recovers exhausted tasks in bounded batches, preserves errors, and drains an empty queue', async () => {
  const one = await enqueue(),
    two = await enqueue();
  await db
    .updateTable('analytics_tasks')
    .set({
      status: 'running',
      lease_owner: 'dead',
      lease_expires_at: new Date(0),
      attempt_count: 2,
    })
    .where('id', 'in', [one, two])
    .execute();
  await db
    .updateTable('analytics_tasks')
    .set({ error_code: 'prior_error', error_detail: 'Prior failure' })
    .where('id', '=', two)
    .execute();
  expect(
    await recoverAnalyticsLeases(db, 1, { workspaceId: t.workspaceId, taskIds: [one, two] }),
  ).toBe(1);
  expect(await worker(successful).runUntilIdle()).toBe(0);
  expect(await queueTask(one)).toMatchObject({
    status: 'failed',
    attempt_count: 3,
    error_code: policy.task_queue.max_attempts_error,
    lease_owner: null,
  });
  expect(await queueTask(two)).toMatchObject({
    status: 'failed',
    attempt_count: 3,
    error_code: 'prior_error',
    error_detail: 'Prior failure',
  });
});

it('requires target-compatible structural evidence rather than schema claims alone', async () => {
  const category = randomUUID();
  await db
    .insertInto('commerce_categories')
    .values({
      id: category,
      ...{ workspace_id: t.workspaceId, project_id: t.projectId },
      name: 'Tools',
      normalized_name: 'tools',
      role: 'leaf',
      canonical_url: '',
      field_sources: {},
      source_analysis_id: null,
      projector_version: policy.commerce.projector_version,
      created_at: new Date(),
      updated_at: new Date(),
    })
    .execute();
  await enqueueTargets([{ kind: 'category', id: category }]);
  await worker(successful, fetcher).runOnce();
  expect(await candidates()).toEqual([]);
  const id = await enqueue();
  await worker(successful, async (url, options) => ({
    ...(await fetcher(url, options)),
    url: 'https://merchant.example/guide',
    body: Buffer.from(
      '<html><head><title>Editorial</title></head><body><main><article>Editorial content<script type="application/ld+json">{"@type":"Product","name":"Claim"}</script></article></main></body></html>',
    ),
  })).runOnce();
  expect(await queueTask(id)).toMatchObject({ status: 'succeeded' });
  expect(await candidates()).toEqual([]);
});

it('uses bounded product qualifiers and separate category merchant intent', () => {
  expect(
    discoveryQuery(target, {
      name: 'tool',
      attributes: {
        type: 'thermometer',
        wireless: 'Bluetooth',
        availability: 'In stock',
        rating: 4.6,
        review_count: 12,
        condition: 'NewCondition',
        product_id: 'P-1',
        color: 'Navy',
      },
      price: 40,
      currency: 'USD',
    }),
  ).toBe('buy tool thermometer Bluetooth Navy price USD 25 to 75 online store');
  expect(discoveryQuery({ ...target, kind: 'category' }, { name: 'Tools', price: 40 })).toBe(
    'buy Tools online store',
  );
});

it('falls back from failed Tavily to the existing Keenable transport and refuses credential redirects', async () => {
  const sent: { url: string; init?: RequestInit }[] = [];
  const search = competitorSearch(
    { TAVILY_API_KEY: 'test-tavily', KEENABLE_API_KEY: 'test-keenable' },
    async (input, init) => {
      sent.push({ url: String(input), init });
      return String(input).includes('tavily')
        ? new Response('', { status: 503 })
        : Response.json({
            results: [
              {
                source_id: 'provider-source-123',
                url: 'https://merchant.example/products/tool',
                title: 'Tool',
                snippet: 'Evidence',
              },
            ],
          });
    },
  );
  const records: Record<string, unknown>[] = [];
  const restore = setLogSink((line) => records.push(JSON.parse(line) as Record<string, unknown>));
  let outcome;
  try {
    outcome = await search('buy tool online store', 'en-US', meter);
  } finally {
    setLogSink(restore);
  }
  expect(records.filter((entry) => entry.event === 'commerce_competitor_search_failed')).toEqual([
    expect.objectContaining({
      provider: 'tavily',
      error_class: 'ProviderError',
      error_code: 'server_error',
      elapsed_ms: expect.any(Number),
    }),
  ]);
  expect(outcome).toMatchObject({
    status: 'succeeded',
    providerVersion: policy.discovery.constants.keenable_research_version,
    results: [
      {
        content: 'Evidence',
        source_id: 'provider-source-123',
        processing_version: policy.discovery.constants.keenable_research_version,
        provider: 'keenable',
      },
    ],
  });
  expect(sent.map((row) => [row.url, row.init?.redirect])).toEqual([
    ['https://api.tavily.com/search', 'error'],
    ['https://api.keenable.ai/v1/search', 'error'],
  ]);
  expect(JSON.parse(String(sent[0]!.init!.body))).toMatchObject({
    query: 'buy tool online store en-US',
    max_results: policy.commerce.discovery.provider_result_limit,
  });
  let called = false;
  expect(() =>
    competitorSearch(
      { TAVILY_API_KEY: 'test-key', TAVILY_ENDPOINT: 'https://attacker.example/search' },
      async () => {
        called = true;
        return Response.json({ results: [] });
      },
    ),
  ).toThrow(/TAVILY_ENDPOINT/u);
  expect(called).toBe(false);
});
