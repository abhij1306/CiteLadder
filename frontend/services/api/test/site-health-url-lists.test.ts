import { inventoryPageSchema, pagesPageSchema } from '@citeladder/contracts/site-health';
import { sql } from 'kysely';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { record } from '../src/db/json.ts';
import { sitePages } from '../src/mcp/evidence-site.ts';
import { deleteProject, finishProjectDeletion } from '../src/projects/deletion.ts';
import { valueKindCoverage } from '../src/site-health/coverage.ts';
import { knownUrlsByKind } from '../src/site-health/known-urls.ts';
import { crawlProjection } from '../src/site-health/reads/crawl-projection.ts';
import { inventory, pageDetail, pages } from '../src/site-health/reads/pages.ts';
import { setupSettings } from '../src/site-health/site-setup-task.ts';
import { mapOf, url, urlset } from './site-health-acquisition-support.ts';
import { controlHarness } from './site-health-control-support.ts';
import type { SiteSeed } from './site-health-fixtures.ts';
import { readFixtures } from './site-health-read-support.ts';
import { at, crawlAt, urlListHarness } from './site-health-url-list-support.ts';
import { testDatabase } from './support.ts';

const db = testDatabase();
const harness = controlHarness(db);
const { fixtures } = harness;
const { setup, list, firstCrawl, laterCrawl, observed, entries, prune } = urlListHarness(
  db,
  fixtures,
);
afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  await harness.cleanup();
  await db.destroy();
});

const OLD = ['/a', '/b', '/c'];
const NEW = [...OLD, '/new'];
const paging = { limit: 10, cursor: null };
const urlList = async (seed: SiteSeed) =>
  (await crawlProjection(db, await setup.crawlRow(seed))).url_list;
const mapped = { state: 'mapped', url_count: 3, partial: false };
const mapFacts = (complete: boolean) => ({
  complete_list: complete ? 'map' : null,
  sitemap: { fetched: false, file_count: 0, discovered_count: 0, unread_count: 0 },
  url_map: mapped,
});

describe('superseded URL lists', () => {
  it('go once a newer list is complete, in that project alone', async () => {
    const old = await firstCrawl(OLD);
    const latest = await laterCrawl(old, NEW);
    const project = await fixtures.otherProject(old);
    await db
      .updateTable('site_crawls')
      .set(crawlAt(30))
      .where('id', '=', project.crawlId)
      .execute();
    await list(
      project,
      OLD.map((path) => ({ path })),
    );
    const workspace = await firstCrawl(OLD);
    await laterCrawl(workspace, NEW);

    expect(await prune(old)).toEqual({ removed: 3, pending: false });

    expect([await observed(old), await entries(old)]).toEqual([[], []]);
    expect([await observed(latest), await entries(latest)]).toEqual([NEW, NEW]);
    expect([await observed(project), await entries(project)]).toEqual([OLD, OLD]);
    expect(await observed(workspace)).toEqual(OLD);
    const urls = await db
      .selectFrom('site_urls')
      .select('first_seen_crawl_id')
      .where('project_id', '=', old.projectId)
      .where('first_seen_crawl_id', '=', old.crawlId)
      .execute();
    expect(urls).toHaveLength(3);
  });

  it.each([
    ['running', { status: 'running', discovery_status: 'pending', completed_at: null }],
    ['failed', { status: 'failed' }],
    ['cancelled', { status: 'cancelled' }],
    ['a page rerun', { configuration: JSON.stringify({ page_rerun: true }) }],
    ['a sample', { sample_mode: true }],
    ['just completed', { completed_at: new Date() }],
    ['cut by a file, size or time limit', crawlAt(10, { complete_list: null })],
    ['from a release that did not record completeness', crawlAt(10, { complete_list: undefined })],
    ['map-only', crawlAt(10, mapFacts(true))],
    ['without a list', { discovered_url_count: 0 }],
  ])('stay while the newer crawl is %s', async (_name, values) => {
    const old = await firstCrawl(OLD);
    await laterCrawl(old, NEW, values);
    expect(await prune(old)).toEqual({ removed: 0, pending: false });
    expect(await observed(old)).toEqual(OLD);

    if ('discovery_status' in values)
      await db
        .updateTable('site_crawls')
        .set({ status: 'failed', completed_at: new Date() })
        .where('project_id', '=', old.projectId)
        .where('status', '=', 'running')
        .execute();
    await laterCrawl(old, NEW, crawlAt(5));
    await prune(old);
    expect(await observed(old)).toEqual([]);
  });

  it('stay while an older crawl of the project still runs, as a rerun can republish its scores', async () => {
    const old = await firstCrawl(OLD);
    const rerun = await fixtures.sibling(old, {
      ...crawlAt(15),
      status: 'running',
      completed_at: null,
      configuration: JSON.stringify({ page_rerun: true }),
    });
    await laterCrawl(old, NEW);
    await prune(old);
    expect(await observed(old)).toEqual(OLD);
    await db
      .updateTable('site_crawls')
      .set({ status: 'completed', completed_at: new Date() })
      .where('id', '=', rerun)
      .execute();
    await prune(old);
    expect(await observed(old)).toEqual([]);
  });

  it('that came from a map alone give way to a complete map or a sitemap', async () => {
    for (const newer of [mapFacts(true), {}]) {
      const old = await firstCrawl([], mapFacts(true)); // NOSONAR
      await list(
        old,
        OLD.map((path) => ({ path, source: 'map' as const })),
      ); // NOSONAR
      await laterCrawl(old, NEW, crawlAt(12, mapFacts(false))); // NOSONAR
      expect(await prune(old)).toEqual({ removed: 0, pending: false }); // NOSONAR
      await laterCrawl(old, NEW, crawlAt(10, newer)); // NOSONAR
      await prune(old); // NOSONAR
      expect(await observed(old)).toEqual([]); // NOSONAR
    }
  });

  it('stay while a task of their crawl is open or a cancelled crawl awaits publication', async () => {
    const old = await firstCrawl(OLD);
    await laterCrawl(old, NEW);
    const task = await fixtures.task(old, 'change_intel');
    await prune(old);
    expect(await observed(old)).toEqual(OLD);

    await db
      .updateTable('site_crawl_tasks')
      .set({ status: 'succeeded' })
      .where('id', '=', task)
      .execute();
    await db
      .updateTable('site_crawls')
      .set({ status: 'cancelled' })
      .where('id', '=', old.crawlId)
      .execute();
    await prune(old);
    expect(await observed(old)).toEqual(OLD);

    await fixtures.snapshot(old);
    await prune(old);
    expect(await observed(old)).toEqual([]);
  });

  it('leave audited and tracked pages, whose detail still opens', async () => {
    const old = await firstCrawl(OLD);
    const audited = await readFixtures(db, fixtures).page(old, '/audited');
    await fixtures.sitemapEntry(old, { siteUrlId: audited.id, url: url('/audited') });
    const tracked = await list(old, [{ path: '/tracked' }]);
    await fixtures.monitor(old, [...tracked.values()]);
    await fixtures.monitor(old, []);
    await laterCrawl(old, [...NEW, '/audited', '/tracked']);

    expect((await prune(old)).removed).toBe(3);

    expect(await entries(old)).toEqual(['/audited', '/tracked']);
    expect(await observed(old)).toHaveLength(2);
    const detail = await pageDetail(db, old.workspaceId, old.crawlId, audited.id);
    expect(detail.normalized_url).toBe(url('/audited'));
  });

  it('read as removed in every view, with the crawl’s counts intact', async () => {
    const old = await firstCrawl(OLD);
    const latest = await laterCrawl(old, NEW);
    await prune(old);

    const removed = { kind: 'removed', found: 3 };
    expect(await crawlProjection(db, await setup.crawlRow(old))).toMatchObject({
      url_list: removed,
      visible_url_count: 3,
    });
    const listed = await pages(db, old.workspaceId, old.crawlId, {}, 'url', paging);
    expect(pagesPageSchema.parse(listed)).toMatchObject({ items: [], url_list: removed });
    const stored = await inventory(db, old.workspaceId, latest.crawlId, {}, paging);
    expect(inventoryPageSchema.parse(stored)).toMatchObject({ url_list: { kind: 'kept' } });
    expect(stored.items).toHaveLength(4);
    const evidence = await sitePages(
      { db, scope: { workspaceId: old.workspaceId, projectId: old.projectId }, origin: '' },
      { crawl_id: old.crawlId },
    );
    expect(evidence).toMatchObject({ coverage: { url_list: removed } });
  });

  it('read as removed in a crawl that only showed them through an older one', async () => {
    const old = await firstCrawl(OLD);
    const between = await laterCrawl(old, [], {
      ...crawlAt(15),
      status: 'failed',
      site_facts: null,
      admitted_url_count: 0,
    });
    const latest = await laterCrawl(between, NEW);
    expect(await urlList(between)).toEqual({ kind: 'kept' });
    await prune(old);
    expect(await urlList(between)).toEqual({ kind: 'removed', found: 0 });
    expect(await urlList(latest)).toEqual({ kind: 'kept' });
  });

  it('of tracked pages only are not called removed', async () => {
    const old = await firstCrawl(OLD);
    const urls = await db
      .selectFrom('site_urls')
      .select('id')
      .where('project_id', '=', old.projectId)
      .execute();
    await fixtures.monitor(
      old,
      urls.map((row) => row.id),
    );
    await laterCrawl(old, NEW);
    expect(await prune(old)).toEqual({ removed: 0, pending: false });
    expect(await urlList(old)).toEqual({ kind: 'kept' });
  });
});

describe('pruning URL lists', () => {
  it('resumes after an interruption, reading as removed from the first batch', async () => {
    const old = await firstCrawl(OLD);
    await laterCrawl(old, NEW);
    expect(await prune(old, { batches: 1 })).toEqual({ removed: 2, pending: true });
    expect(await observed(old)).toHaveLength(1);
    expect(await entries(old)).toHaveLength(1);
    expect(await urlList(old)).toEqual({ kind: 'removed', found: 3 });

    expect(await prune(old)).toEqual({ removed: 1, pending: false });
    expect(await observed(old)).toEqual([]);
    expect(await prune(old)).toEqual({ removed: 0, pending: false });
  });

  it('gets past more kept pages than one run reads', async () => {
    const old = await firstCrawl(OLD);
    const listed = await db
      .selectFrom('site_url_observations')
      .select('site_url_id')
      .where('crawl_id', '=', old.crawlId)
      .orderBy('site_url_id')
      .execute();
    await fixtures.monitor(
      old,
      listed.slice(0, 2).map((row) => row.site_url_id),
    );
    await laterCrawl(old, NEW);
    const run = () => prune(old, { batch: 1, batches: 1 });
    expect(await run()).toEqual({ removed: 0, pending: true });
    expect(await urlList(old)).toEqual({ kind: 'kept' });
    expect(await run()).toEqual({ removed: 0, pending: true });
    expect(await run()).toEqual({ removed: 1, pending: true });
    expect(await observed(old)).toHaveLength(2);
  });

  it('skips a crawl another runner holds and removes each row once', async () => {
    const old = await firstCrawl(OLD);
    await laterCrawl(old, NEW);
    await db.transaction().execute(async (trx) => {
      await trx
        .selectFrom('site_crawls')
        .select('id')
        .where('id', '=', old.crawlId)
        .forUpdate()
        .execute();
      expect(await prune(old)).toEqual({ removed: 0, pending: false });
    });
    expect(await observed(old)).toEqual(OLD);
    const runs = await Promise.all([prune(old), prune(old)]);
    expect(runs.reduce((sum, run) => sum + run.removed, 0)).toBe(3);
    expect(await observed(old)).toEqual([]);
  });

  it('leaves a project alone once its deletion holds or marks it, and lets it finish', async () => {
    const old = await firstCrawl(OLD);
    await laterCrawl(old, NEW);
    const scope = { workspaceId: old.workspaceId, projectId: old.projectId };
    expect((await prune(old, { batches: 1 })).removed).toBe(2);
    await db.transaction().execute(async (trx) => {
      await trx
        .selectFrom('projects')
        .select('id')
        .where('id', '=', old.projectId)
        .forUpdate()
        .execute();
      expect(await prune(old)).toEqual({ removed: 0, pending: false });
    });
    await deleteProject(db, scope);
    expect(await prune(old)).toEqual({ removed: 0, pending: false });
    const [finished] = await Promise.all([finishProjectDeletion(db, scope), prune(old)]);
    expect(finished).toBe('removed');
  });

  it('gives up on a blocked batch within its time budget', async () => {
    const old = await firstCrawl(OLD);
    await laterCrawl(old, NEW);
    await db.transaction().execute(async (trx) => {
      await sql`select id from site_url_observations where crawl_id = ${old.crawlId}::uuid
        for update`.execute(trx);
      const startedAt = performance.now();
      await expect(prune(old, { budgetSeconds: 0.3 })).rejects.toThrow(/statement timeout/u);
      expect(performance.now() - startedAt).toBeLessThan(3000);
    });
    expect(await observed(old)).toEqual(OLD);
    expect((await prune(old)).removed).toBe(3);
  });
});

describe('stored URL limit', () => {
  const listing = ['/products/a', '/products/b', '/products/c', '/blog/d', '/blog/e'].map(url);
  async function walked(limit: number | null) {
    const seed = await setup.crawl({
      discovery: 'pending',
      config: { automatic_monitor_limit: 1, stored_url_limit: limit },
    });
    const task = await setup.queued(seed, 'site_setup');
    const site = setup.worker(
      {
        '/robots.txt': { body: 'User-agent: *\n', contentType: 'text/plain' },
        '/sitemap.xml': urlset(...listing),
      },
      [],
      mapOf([]),
    );
    await setup.run(site, task);
    expect(await setup.task(task)).toMatchObject({ status: 'succeeded' });
    return seed;
  }

  it('bounds what a crawl stores and keeps the totals found', async () => {
    const seed = await walked(3);
    const stored = await observed(seed);
    expect(stored).toHaveLength(3);
    expect(await entries(seed)).toEqual(stored);
    expect(await setup.tasks(seed, 'analyze')).toHaveLength(1);
    const crawl = await setup.crawlRow(seed);
    expect(await crawlProjection(db, crawl)).toMatchObject({
      url_list: { kind: 'capped', found: 5, kept: 3 },
      discovered_count: 5,
      visible_url_count: 3,
      counters: { discovered: 5 },
    });
    const known = await knownUrlsByKind(db, crawl);
    expect(Object.fromEntries(known)).toEqual({ product: 3, article: 2 });
    expect((await valueKindCoverage(db, crawl)).filter((row) => row.found > 0)).toEqual([
      expect.objectContaining({ kind: 'product', found: 3 }),
      expect.objectContaining({ kind: 'article', found: 2 }),
    ]);
  });

  it('leaves the total found in place once the bounded list is removed', async () => {
    const seed = await walked(3);
    await db
      .updateTable('site_crawls')
      .set({ status: 'completed', created_at: at(20), completed_at: at(20) })
      .where('id', '=', seed.crawlId)
      .execute();
    await db
      .updateTable('site_crawl_tasks')
      .set({ status: 'succeeded' })
      .where('crawl_id', '=', seed.crawlId)
      .execute();
    await laterCrawl(seed, await observed(seed));
    await prune(seed);
    const crawl = await setup.crawlRow(seed);
    expect(await crawlProjection(db, crawl)).toMatchObject({
      url_list: { kind: 'removed', found: 5 },
      discovered_count: 5,
      visible_url_count: 3,
    });
  });

  it('withholds the total found where the crawl withholds its counts', async () => {
    const crawl = await setup.crawlRow(await walked(3));
    const configuration = { ...record(crawl.configuration), count_disclosure: false };
    expect(await crawlProjection(db, { ...crawl, configuration })).toMatchObject({
      url_list: { kind: 'capped', found: null, kept: 3 },
      discovered_count: null,
    });
  });

  it('does not touch a crawl without one or within it', async () => {
    for (const limit of [null, 5]) {
      const seed = await walked(limit); // NOSONAR
      expect(await observed(seed)).toHaveLength(5); // NOSONAR
      expect(await crawlProjection(db, await setup.crawlRow(seed))).toMatchObject({
        url_list: { kind: 'kept' },
        discovered_count: 5,
      });
    }
  });
});

describe('a complete list', () => {
  const robots = (...paths: string[]) => ({
    body: `User-agent: *\n${paths.map((path) => `Sitemap: ${url(path)}\n`).join('')}`,
    contentType: 'text/plain',
  });
  const index = (...paths: string[]) => ({
    contentType: 'application/xml',
    body: `<sitemapindex>${paths.map((path) => `<sitemap><loc>${url(path)}</loc></sitemap>`).join('')}</sitemapindex>`,
  });
  const two = urlset(url('/a'), url('/b'));
  const walk = async (
    site: Parameters<typeof setup.worker>[0],
    options: { env?: Record<string, string>; map?: ReturnType<typeof mapOf>; limit?: number } = {},
  ) => {
    const seed = await setup.crawl({
      discovery: 'pending',
      config: { automatic_monitor_limit: 1, stored_url_limit: options.limit ?? null },
    });
    const task = await setup.queued(seed, 'site_setup');
    const worker = setup.worker(
      { '/robots.txt': robots(), ...site },
      [],
      options.map ?? mapOf([url('/m')]),
    );
    await setup.walkSetup(worker, task, setupSettings(options.env ?? {}));
    expect(await setup.task(task)).toMatchObject({ status: 'succeeded' });
    return record((await setup.crawlRow(seed)).site_facts).complete_list ?? null;
  };

  it('is a sitemap read in full, or stopped only by an address ceiling', async () => {
    expect(await walk({ '/sitemap.xml': two })).toBe('sitemap');
    expect(await walk({ '/sitemap.xml': two }, { limit: 1 })).toBe('sitemap');
    expect(
      await walk({ '/sitemap.xml': two }, { env: { SITE_HEALTH_MAX_SITEMAP_URLS: '1' } }),
    ).toBe('address_limit');
    expect(
      await walk({
        '/robots.txt': robots('/one.xml', '/two.xml'),
        '/one.xml': two,
        '/two.xml': two,
      }),
    ).toBe('sitemap');
  });

  it('is never one cut short, refused, unread, empty or doubtful', async () => {
    const files = {
      '/sitemap.xml': index('/one.xml', '/two.xml'),
      '/one.xml': two,
      '/two.xml': two,
    };
    expect(await walk(files, { env: { SITE_HEALTH_MAX_SITEMAP_DOCUMENTS: '2' } })).toBeNull();
    for (const status of [403, 404, 503]) {
      const refused = { body: '', status };
      expect(await walk({ ...files, '/two.xml': refused })).toBeNull(); // NOSONAR
      const declared = {
        '/robots.txt': robots('/one.xml', '/two.xml'),
        '/one.xml': two,
        '/two.xml': refused,
      };
      expect(await walk(declared)).toBeNull(); // NOSONAR
    }
    for (const status of [403, 503])
      expect(await walk({ '/sitemap.xml': { body: '', status } })).toBeNull(); // NOSONAR
    expect(await walk({ '/sitemap.xml': urlset() })).toBeNull();
    expect(
      await walk({ '/robots.txt': { body: '', status: 503 }, '/sitemap.xml': two }),
    ).toBeNull();
  });

  it('is a map only when the site has no sitemap and the map is whole', async () => {
    expect(await walk({})).toBe('map');
    expect(await walk({}, { map: mapOf([url('/m')], [], true) })).toBeNull();
    expect(await walk({}, { map: mapOf([]) })).toBeNull();
  });
});
