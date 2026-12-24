import { pageDetailSchema } from '@citeladder/contracts/site-health';
import { afterAll, expect, it, vi } from 'vitest';
import {
  buildLinkMetrics,
  decodedLinkMetrics,
  encodedLinkMetrics,
} from '../src/site-health/link-graph.ts';
import { LinkCompactor, type LinkPage } from '../src/site-health/link-compact.ts';
import { policy } from '../src/config.ts';
import { computeOffThread, WorkerMemoryLimitError } from '../src/workers/compute-thread.ts';
import { SiteHealthWorker } from '../src/workers/site-health-worker.ts';
import { siteWorkerSettings } from '../src/site-health/runtime.ts';
import { SITE_HEALTH_LANE, TaskQueue } from '../src/queue/task-queue.ts';
import { record } from '../src/db/json.ts';
import { pageDetail, pages } from '../src/site-health/reads/pages.ts';
import { siteLinks } from '../src/mcp/evidence-site.ts';
import { testConfig, testDatabase } from './support.ts';
import { SiteFixtures } from './site-health-fixtures.ts';
import { turnsDuring } from './event-loop-turns.ts';

const anchor = (url: string, region = 'main', rel = '', text = '') => ({
  url,
  region,
  rel,
  anchor_text: text,
  is_internal: true,
});
function page(
  id: string,
  path: string,
  anchors: unknown[] = [],
  extra: Partial<LinkPage> = {},
): LinkPage {
  const url = `https://example.test${path}`;
  return {
    id,
    url,
    finalUrl: url,
    artifactId: `artifact-${id}`,
    facts: { links: { anchors } },
    aliases: [],
    ...extra,
  };
}
async function graph(pages: LinkPage[]) {
  const metrics = await buildLinkMetrics(pages, 'https://example.test/');
  return new Map(metrics.map((row) => [row.site_url_id, row]));
}
it('collapses repeated destinations, retains off-crawl links and only follows eligible paths', async () => {
  const rows = await graph([
    page('home', '/', [anchor('/category', 'nav'), anchor('/category'), anchor('/outside')]),
    page('category', '/category', [anchor('/product', 'main', 'nofollow sponsored')]),
    page('product', '/product'),
  ]);
  expect(rows.get('home')!.outbound_count).toBe(2);
  expect(rows.get('category')!.top_inbound[0]!.anchor_count).toBe(2);
  expect(rows.get('category')!.reachable_from_home).toBe(true);
  expect(rows.get('product')!.reachable_from_home).toBe(false);
  expect(rows.get('product')!.nofollow_inbound_count).toBe(1);
  expect(rows.get('product')!.source_artifact_ids).toEqual([
    'artifact-category',
    'artifact-product',
  ]);
  expect(rows.get('home')!.source_artifact_ids).toEqual(['artifact-category', 'artifact-home']);
});
it('links a page through an encoded tracking query, as discovery admitted it', async () => {
  const rows = await graph([
    page('home', '/', [anchor('https://example.test/swim%3Fintpromo=summer')]),
    page('swim', '/swim'),
  ]);
  expect(rows.get('swim')!.inbound_count).toBe(1);
  expect(rows.get('swim')!.reachable_from_home).toBe(true);
});
it('exact nodes win redirect aliases and ambiguous aliases remain unobserved', async () => {
  const pages = [
    page('home', '/', [anchor('/new'), anchor('/ambiguous'), anchor('/old-alias')]),
    page('old', '/old', [], {
      finalUrl: 'https://example.test/new',
      aliases: ['https://example.test/ambiguous', 'https://example.test/old-alias'],
    }),
    page('new', '/new', [], { aliases: ['https://example.test/ambiguous'] }),
  ];
  const rows = await graph(pages);
  expect(rows.get('new')!.inbound_count).toBe(1);
  expect(rows.get('old')!.inbound_count).toBe(1);
  expect(
    rows.get('home')!.top_outbound.find((row) => row.url.endsWith('/ambiguous'))!.site_url_id,
  ).toBeNull();
  expect((await graph([...pages].reverse())).get('home')).toEqual(rows.get('home'));
});
it('mixed follow/nofollow edges retain their individual weights and dangling authority', async () => {
  const rows = await graph([
    page('home', '/', [
      anchor('/main'),
      anchor('/nav', 'nav'),
      anchor('/nofollow', 'main', 'nofollow'),
      anchor('/mixed', 'nav'),
      anchor('/mixed', 'main', 'nofollow'),
    ]),
    ...['main', 'nav', 'nofollow', 'mixed', 'disconnected'].map((id) => page(id, `/${id}`)),
  ]);
  expect([...rows.values()].reduce((sum, row) => sum + row.authority_share, 0)).toBeCloseTo(1, 12);
  expect(rows.get('main')!.authority_share).toBeGreaterThan(rows.get('mixed')!.authority_share);
  expect(rows.get('mixed')!.authority_share).toBeGreaterThan(rows.get('nav')!.authority_share);
  expect(rows.get('nav')!.authority_share).toBeGreaterThan(rows.get('nofollow')!.authority_share);
  expect(rows.get('disconnected')!.authority_share).toBeGreaterThan(0);
  expect(rows.get('mixed')!.nofollow_inbound_count).toBe(1);
});
it('page nofollow stops reachability and empty crawls have no fabricated metrics', async () => {
  const rows = await graph([
    page('home', '/', [anchor('/child')], {
      facts: { robots: { nofollow: true }, links: { anchors: [anchor('/child')] } },
    }),
    page('child', '/child'),
  ]);
  expect(rows.get('child')!.reachable_from_home).toBe(false);
  expect((await graph([page('child', '/child')])).get('child')!.reachable_from_home).toBeNull();
  expect(await buildLinkMetrics([], 'https://example.test/')).toEqual([]);
});
it('groups generic and reused labels while retaining destination-specific lexical evidence', async () => {
  const targetFacts = { title: 'Analytics platform', headings: { h1_texts: ['Analytics'] } };
  const labels = await graph([
    page('home', '/', [
      anchor('/analytics', 'main', '', 'click here'),
      anchor('/analytics', 'main', '', 'shared label'),
      anchor('/reports', 'nav', '', 'shared label'),
    ]),
    page('analytics', '/analytics', [], { facts: targetFacts }),
    page('reports', '/reports', [], { facts: targetFacts }),
  ]);
  const row = labels.get('home')!;
  expect(row.anchor_diagnostics.find((entry) => entry.kind === 'generic')!.occurrences).toBe(1);
  const reused = row.anchor_diagnostics.find((entry) => entry.kind === 'repeated_destination')!;
  expect(reused.occurrences).toBe(2);
  expect(reused.destination_count).toBe(2);
  const products = Array.from(
    { length: 12 },
    (_, index) => `/products/p${String(index).padStart(2, '0')}`,
  );
  const shared = await graph([
    page(
      'home',
      '/',
      products.map((path) => anchor(path, 'main', '', 'Shop now')),
    ),
    ...products.map((path, index) => page(`p${index}`, path)),
  ]);
  const shop = shared.get('home')!;
  const shopNow = shop.anchor_diagnostics.find((entry) => entry.kind === 'repeated_destination')!;
  expect(shopNow.destination_count).toBe(12);
  expect(shopNow.destinations).toEqual(
    products.slice(0, 10).map((path) => `https://example.test${path}`),
  );
  expect(
    row.anchor_diagnostics.filter((entry) => entry.kind === 'low_lexical_alignment'),
  ).toHaveLength(3);
});
it('counts links in a hidden menu for reachability but never as main content', async () => {
  const menu = (url: string) => ({ url, rel: '', is_internal: true });
  const rows = await graph([
    page('home', '/', [], {
      facts: {
        links: {
          anchors: [anchor('/featured', 'main', '', 'Featured')],
          unrendered_anchors: [menu('/collections/launch-monitors'), menu('/featured')],
        },
      },
    }),
    page('featured', '/featured'),
    page('monitors', '/collections/launch-monitors', [anchor('/collections/launch-monitors/gc3')]),
    page('gc3', '/collections/launch-monitors/gc3'),
  ]);
  const monitors = rows.get('monitors')!;
  expect(monitors.inbound_count).toBe(1);
  expect(monitors.main_content_inbound_count).toBe(0);
  expect(monitors.reachable_from_home).toBe(true);
  expect(rows.get('gc3')!.reachable_from_home).toBe(true);
  expect(rows.get('featured')!.top_inbound[0]).toEqual({
    site_url_id: 'home',
    url: 'https://example.test/',
    anchor_count: 2,
    main_content: true,
    nofollow: false,
    rel: [],
  });
});
it('computes a 200-page storefront link graph inside a 64 MB computation thread', async () => {
  const paths = Array.from({ length: 200 }, (_, index) => (index ? `/products/p${index}` : '/'));
  const menu = paths.slice(0, 140);
  const compactor = new LinkCompactor();
  for (const [index, path] of paths.entries())
    await compactor.add(
      // NOSONAR
      page(`p${String(index).padStart(4, '0')}`, path, [], {
        facts: {
          title: `Product ${index}`,
          links: {
            anchors: [
              ...menu.slice(0, 40).map((target, at) => anchor(target, 'nav', '', `Menu ${at}`)),
              ...Array.from({ length: 14 }, (_, at) =>
                anchor(paths[(index * 7 + at) % paths.length]!, 'main', '', `Related ${at}`),
              ),
            ],
            unrendered_anchors: menu.slice(40).map((target) => anchor(target)),
          },
        },
      }),
    );
  const encoded = await computeOffThread<Uint8Array[]>(
    new URL('../src/site-health/link-metrics-thread.ts', import.meta.url),
    { links: compactor.result(), homeUrl: 'https://example.test/' },
    { memoryMb: 64, timeoutMs: 30_000 },
  );
  const rows = [...decodedLinkMetrics(encoded)];
  expect(rows).toHaveLength(200);
  expect(rows[0]).toMatchObject({ site_url_id: 'p0000', outbound_count: 140, inbound_count: 200 });
});
it('lets other work run between the links of one page, and stops with its task', async () => {
  const links = Array.from({ length: 20 }, (_, at) => anchor(`/p${at}`));
  const compactor = new LinkCompactor();
  expect(await turnsDuring(() => compactor.add(page('home', '/', links)))).toBeGreaterThan(10);
  expect(compactor.links).toBe(20);
  const stopped = AbortSignal.abort(new Error('stopped'));
  await expect(turnsDuring(() => compactor.add(page('home', '/', links), stopped))).rejects.toThrow(
    'stopped',
  );
});
it('keeps the most repeated anchor findings of a page past its limit, with the full counts', async () => {
  const settings = policy.site_health.link_metrics;
  const original = { ...settings };
  const compactor = new LinkCompactor();
  const generic = ['click here', 'read more', 'learn more', 'view more'];
  const anchors = generic.flatMap((text, at) =>
    Array.from({ length: at + 1 }, (_, to) => anchor(`/${at}-${to}`, 'main', '', text)),
  );
  await compactor.add(page('home', '/', anchors));
  await compactor.add(page('other', '/other', [anchor('/x', 'main', '', 'click here')]));
  const diagnostics = () =>
    [...decodedLinkMetrics(encodedLinkMetrics(compactor.result(), 'https://example.test/'))].map(
      (row) => ({
        rows: JSON.parse(row.anchor_diagnostics) as unknown,
        counts: JSON.parse(row.anchor_diagnostic_counts ?? 'null') as unknown,
      }),
    );
  const [whole, other] = diagnostics();
  expect(whole!.rows).toHaveLength(8);
  expect(whole!.counts).toBeNull();
  try {
    Object.assign(settings, { diagnostic_page_rows: 3, encoded_chunk_chars: 1 });
    const [cut, unchanged] = diagnostics();
    expect(cut).toMatchObject({
      rows: [
        { kind: 'generic', anchor_text: 'learn more', occurrences: 3 },
        { kind: 'generic', anchor_text: 'view more', occurrences: 4 },
        { kind: 'repeated_destination', anchor_text: 'view more', occurrences: 4 },
      ],
      counts: { generic: 4, repeated_destination: 4 },
    });
    expect(unchanged).toEqual(other);
    Object.assign(settings, original, { diagnostic_page_bytes: 230 });
    expect(diagnostics()[0]).toMatchObject({
      rows: [{ kind: 'generic', anchor_text: 'read more', occurrences: 2 }],
      counts: { generic: 4, repeated_destination: 4 },
    });
  } finally {
    Object.assign(settings, original);
  }
});
it('refuses a crawl whose distinct link text outgrows its limit, but not one that repeats it', async () => {
  const settings = policy.site_health.link_metrics;
  const limit = settings.max_text_chars;
  settings.max_text_chars = 400;
  try {
    const repeated = new LinkCompactor();
    await repeated.add(page('home', '/', Array(50).fill(anchor('/a', 'main', '', 'Same'))));
    expect(repeated.links).toBe(50);
    const distinct = Array.from({ length: 50 }, (_, at) => anchor(`/p${at}`));
    await expect(new LinkCompactor().add(page('home', '/', distinct))).rejects.toThrow(
      WorkerMemoryLimitError,
    );
  } finally {
    settings.max_text_chars = limit;
  }
});

const db = testDatabase();
const fixtures = new SiteFixtures(db);
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});
const settings = {
  ...siteWorkerSettings({}),
  concurrency: 2,
  retryBase: 0,
  retryMax: 0,
  retryJitter: 0,
  conflictBase: 0,
  conflictJitter: 0,
};
const oneAtATime = { ...settings, concurrency: 1 };
it('persists scoped current-page metrics and admits one architecture successor in the same commit', async () => {
  const seed = await fixtures.crawl();
  const other = await fixtures.crawl();
  const home = await fixtures.page(seed, '/', {
    links: { anchors: [anchor('/product'), anchor('/product', 'nav', 'nofollow')] },
  });
  const product = await fixtures.page(seed, '/product', {});
  await fixtures.page(seed, '/stale', {}, { current: false });
  await fixtures.page(seed, '/failed', {}, { status: 'failed' });
  await fixtures.page(other, '/', {});
  const id = await fixtures.task(seed);
  const worker = fixtures.worker(seed, { owner: 'metrics', settings });
  expect(await worker.runOnce()).toBe(1);
  const rows = await db
    .selectFrom('site_page_link_metrics')
    .selectAll()
    .where('crawl_id', '=', seed.crawlId)
    .execute();
  expect(rows).toHaveLength(2);
  const target = rows.find((row) => row.site_url_id === product.id)!;
  expect(target.reachable_from_home).toBe(true);
  expect(target.nofollow_inbound_count).toBe(1);
  expect(new Set(target.source_artifact_ids)).toEqual(
    new Set([home.artifactId, product.artifactId]),
  );
  const successors = await db
    .selectFrom('site_crawl_tasks')
    .selectAll()
    .where('crawl_id', '=', seed.crawlId)
    .where('task_kind', '=', 'architecture')
    .execute();
  expect(successors).toHaveLength(1);
  expect(
    (
      await db
        .selectFrom('site_crawl_tasks')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirstOrThrow()
    ).status,
  ).toBe('succeeded');
  await db.updateTable('site_crawl_tasks').set({ status: 'queued' }).where('id', '=', id).execute();
  expect(await worker.runOnce()).toBe(2);
  expect(
    await db
      .selectFrom('site_page_link_metrics')
      .select('id')
      .where('crawl_id', '=', seed.crawlId)
      .execute(),
  ).toHaveLength(2);
  expect(
    await db
      .selectFrom('site_page_link_metrics')
      .select('id')
      .where('crawl_id', '=', other.crawlId)
      .execute(),
  ).toHaveLength(0);
  expect(await worker.runOnce()).toBe(0);
});
it('holds the link graphs of two crawls at once, and the next waits', async () => {
  const seeds = [await fixtures.crawl(), await fixtures.crawl(), await fixtures.crawl()];
  const ids: string[] = [];
  for (const seed of seeds) {
    await fixtures.page(seed, '/', {}); // NOSONAR
    ids.push(await fixtures.task(seed)); // NOSONAR
  }
  const statuses = async (status: string) =>
    (
      await db
        .selectFrom('site_crawl_tasks')
        .select('id')
        .where('id', 'in', ids)
        .where('status', '=', status)
        .execute()
    ).length;
  const release = Promise.withResolvers<void>();
  const loaded = vi.spyOn(LinkCompactor.prototype, 'add').mockImplementation(async () => {
    await release.promise;
  });
  try {
    const runs = seeds.map((seed, at) =>
      fixtures.worker(seed, { owner: `graph-${at}`, settings: oneAtATime }).runOnce(),
    );
    await vi.waitFor(async () => expect(await statuses('running')).toBe(3), 20_000);
    await vi.waitFor(() => expect(loaded).toHaveBeenCalledTimes(2), 20_000);
    release.resolve();
    expect(await Promise.all(runs)).toEqual([1, 1, 1]);
    expect(await statuses('succeeded')).toBe(3);
    expect(loaded).toHaveBeenCalledTimes(3);
  } finally {
    release.resolve();
    loaded.mockRestore();
  }
});
it("reads a crawl's link metrics at the formula the crawl wrote, not the current one", async () => {
  const seed = await fixtures.crawl();
  await fixtures.page(seed, '/', { links: { anchors: [anchor('/product')] } }, { observed: true });
  const product = await fixtures.page(seed, '/product', {}, { observed: true });
  await db
    .updateTable('site_page_analyses')
    .set({ web_fundamentals_state: 'measured', aeo_measurement_state: 'measured' })
    .where('crawl_id', '=', seed.crawlId)
    .execute();
  await fixtures.task(seed);
  expect(await fixtures.worker(seed, { owner: 'pinned', settings: oneAtATime }).runOnce()).toBe(1);
  await db
    .updateTable('site_page_link_metrics')
    .set({ formula_version: 'historical' })
    .where('crawl_id', '=', seed.crawlId)
    .execute();
  const detail = await pageDetail(db, seed.workspaceId, seed.crawlId, product.id);
  expect(detail.internal_links).toMatchObject({
    inbound_count: 1,
    formula_version: 'historical',
  });
  const listed = await pages(db, seed.workspaceId, seed.crawlId, {}, 'url', {
    limit: 10,
    cursor: null,
  });
  expect(listed.items.map((row) => [row.normalized_url, row.inbound_count])).toEqual([
    ['https://example.test/', 0],
    ['https://example.test/product', 1],
  ]);
  await db
    .updateTable('site_crawls')
    .set({ inventory_complete: false })
    .where('id', '=', seed.crawlId)
    .execute();
  const partial = await pages(db, seed.workspaceId, seed.crawlId, {}, 'url', {
    limit: 10,
    cursor: null,
  });
  expect(partial.items.map((row) => [row.normalized_url, row.inbound_count])).toEqual([
    ['https://example.test/', null],
    ['https://example.test/product', 1],
  ]);
});
it('reads a page whose anchor findings were cut as partial, with the full counts', async () => {
  const seed = await fixtures.crawl();
  const labels = ['click here', 'click here', 'read more'];
  const anchors = labels.map((text, at) => anchor(`/${at}`, 'main', '', text));
  const home = await fixtures.page(seed, '/', { links: { anchors } }, { observed: true });
  await db
    .updateTable('site_page_analyses')
    .set({ web_fundamentals_state: 'measured', aeo_measurement_state: 'measured' })
    .where('crawl_id', '=', seed.crawlId)
    .execute();
  await fixtures.task(seed);
  const limits = policy.site_health.link_metrics;
  const rows = limits.diagnostic_page_rows;
  limits.diagnostic_page_rows = 1;
  try {
    const worker = fixtures.worker(seed, { owner: 'partial', settings: oneAtATime });
    expect(await worker.runOnce()).toBe(1);
  } finally {
    limits.diagnostic_page_rows = rows;
  }
  const partial = {
    anchor_diagnostics: [{ kind: 'generic', anchor_text: 'click here', occurrences: 2 }],
    anchor_diagnostic_counts: { generic: 2, repeated_destination: 1 },
    anchor_diagnostics_truncated: true,
  };
  const stored = await db
    .selectFrom('site_page_link_metrics')
    .select('anchor_diagnostics')
    .where('site_url_id', '=', home.id)
    .executeTakeFirstOrThrow();
  const list = pageDetailSchema.shape.internal_links.unwrap().shape.anchor_diagnostics;
  expect(list.parse(stored.anchor_diagnostics)).toMatchObject(partial.anchor_diagnostics);
  const detail = await pageDetail(db, seed.workspaceId, seed.crawlId, home.id);
  expect(detail.internal_links).toMatchObject(partial);
  const read = {
    db,
    scope: { workspaceId: seed.workspaceId, projectId: seed.projectId },
    origin: 'https://app.example.test',
  };
  const all = await siteLinks(read, { crawl_id: seed.crawlId });
  expect(all.items).toMatchObject([partial]);
  const named = await siteLinks(read, { crawl_id: seed.crawlId, site_url_ids: [home.id] });
  expect(named.items).toMatchObject([
    { anchor_diagnostic_counts: partial.anchor_diagnostic_counts },
  ]);
});
it('parallel claims are disjoint and give each workspace a turn before another row', async () => {
  const first = await fixtures.crawl();
  const second = await fixtures.crawl();
  const firstIds = await Promise.all([
    fixtures.task(first, 'link_metrics', { priority: 100 }),
    fixtures.task(first, 'link_metrics', { priority: 50 }),
  ]);
  const secondId = await fixtures.task(second, 'link_metrics', { priority: 0 });
  const queue = new TaskQueue(db, SITE_HEALTH_LANE, { leaseTtlSeconds: 60 });
  const batch = await queue.claim({ owner: 'fair', kinds: ['link_metrics'], limit: 2 });
  expect(new Set(batch.map((task) => task.workspace_id))).toEqual(
    new Set([first.workspaceId, second.workspaceId]),
  );
  const rest = await Promise.all([
    queue.claim({ owner: 'one', kinds: ['link_metrics'] }),
    queue.claim({ owner: 'two', kinds: ['link_metrics'] }),
  ]);
  const all = [...batch, ...rest.flat()];
  expect(new Set(all.map((task) => task.id))).toEqual(new Set([...firstIds, secondId]));
  expect(all).toHaveLength(3);
});
it('cancellation after claim prevents both evidence and successor writes', async () => {
  const seed = await fixtures.crawl();
  await fixtures.page(seed, '/', {});
  const id = await fixtures.task(seed);
  const worker = fixtures.worker(seed, { owner: 'cancel', settings });
  const task = await fixtures.claim(worker, seed, 'link_metrics', id);
  await db
    .updateTable('site_crawl_tasks')
    .set({ status: 'cancelled' })
    .where('id', '=', id)
    .execute();
  await worker.execute(task);
  expect(
    await db
      .selectFrom('site_page_link_metrics')
      .select('id')
      .where('crawl_id', '=', seed.crawlId)
      .execute(),
  ).toHaveLength(0);
  expect(
    await db
      .selectFrom('site_crawl_tasks')
      .select('id')
      .where('crawl_id', '=', seed.crawlId)
      .where('task_kind', '=', 'architecture')
      .execute(),
  ).toHaveLength(0);
});
it('rolls back partial evidence and handoff on failure and spends one bounded attempt', async () => {
  const seed = await fixtures.crawl();
  const id = await fixtures.task(seed, 'link_metrics', { maximum: 1 });
  const worker = fixtures.worker(seed, {
    settings,
    executors: {
      link_metrics: async (trx, crawl) => {
        await trx
          .updateTable('site_crawls')
          .set({ site_facts: JSON.stringify({ must_rollback: true }) })
          .where('id', '=', crawl.id)
          .execute();
        throw new Error('recorded failure');
      },
    },
  });
  expect(await worker.runOnce()).toBe(1);
  const task = await db
    .selectFrom('site_crawl_tasks')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  expect(task.status).toBe('failed');
  expect(task.attempt_count).toBe(1);
  const crawl = await db
    .selectFrom('site_crawls')
    .selectAll()
    .where('id', '=', seed.crawlId)
    .executeTakeFirstOrThrow();
  expect(record(crawl.site_facts)).toEqual({});
});
it('lets the heartbeat extend the lease while an executor holds the task fence', async () => {
  const seed = await fixtures.crawl();
  const id = await fixtures.task(seed);
  let beat: unknown;
  const worker: SiteHealthWorker = fixtures.worker(seed, {
    owner: 'beat',
    settings,
    executors: {
      link_metrics: async () => {
        const blocked = new Promise((resolve) => {
          setTimeout(() => resolve('blocked'), 2000);
        });
        beat = await Promise.race([worker.queue.heartbeat(id, 'beat', seed.workspaceId), blocked]);
      },
    },
  });
  expect(await worker.runOnce()).toBe(1);
  expect(beat).toBe(true);
  const task = await db
    .selectFrom('site_crawl_tasks')
    .select('status')
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  expect(task.status).toBe('succeeded');
});
it('requeues database contention without spending a page attempt and fences expired heartbeats', async () => {
  const seed = await fixtures.crawl();
  const id = await fixtures.task(seed);
  const execute = vi.fn(async () => {
    throw Object.assign(new Error('recorded lock conflict'), { code: '40P01' });
  });
  const worker = fixtures.worker(seed, {
    settings: { ...settings, conflictBase: 60 },
    executors: { link_metrics: execute },
  });
  const before = Date.now();
  expect(await worker.runOnce()).toBe(1);
  const task = await db
    .selectFrom('site_crawl_tasks')
    .selectAll()
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  expect(task.status).toBe('retry_wait');
  expect(task.attempt_count).toBe(0);
  expect(task.conflict_count).toBe(1);
  expect(new Date(task.available_at).getTime()).toBeGreaterThanOrEqual(before + 59_000);
  await db
    .updateTable('site_crawl_tasks')
    .set({
      status: 'running',
      lease_owner: 'expired',
      lease_expires_at: new Date(Date.now() - 1000),
    })
    .where('id', '=', id)
    .execute();
  expect(await worker.queue.heartbeat(id, 'expired', seed.workspaceId)).toBe(false);
});
it('leaves a task whose row a cancel still holds to lease recovery instead of failing the pass', async () => {
  const seed = await fixtures.crawl();
  const id = await fixtures.task(seed);
  const impatient = testDatabase(testConfig({ DB_LOCK_TIMEOUT_MS: '100' }));
  const worker = new SiteHealthWorker(impatient, {
    settings,
    taskScope: { workspaceId: seed.workspaceId, crawlId: seed.crawlId },
    executors: { link_metrics: async () => {} },
  });
  const claimed = await fixtures.claim(worker, seed, 'link_metrics', id);
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const holder = db.transaction().execute(async (trx) => {
    await trx
      .selectFrom('site_crawl_tasks')
      .select('id')
      .where('id', '=', id)
      .forUpdate()
      .execute();
    held.resolve();
    await release.promise;
  });
  await held.promise;
  try {
    await worker.execute(claimed);
  } finally {
    release.resolve();
    await holder;
    await impatient.destroy();
  }
  const task = await db
    .selectFrom('site_crawl_tasks')
    .select(['status', 'lease_owner'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
  expect(task).toEqual({ status: 'running', lease_owner: worker.owner });
});
