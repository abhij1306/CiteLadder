import { afterAll, describe, expect, it, vi } from 'vitest';
import { record } from '../src/db/json.ts';
import { fitTrackedSet } from '../src/site-health/admission-writes.ts';
import { candidate } from '../src/site-health/frontier.ts';
import { crawlProjection } from '../src/site-health/reads/crawl-projection.ts';
import { fillTrackedSet, trackingEnded } from '../src/site-health/tracked-set.ts';
import { classifyUrlAdmission } from '../src/site-health/url-admission.ts';
import { controlHarness } from './site-health-control-support.ts';
import { testConfig, testDatabase } from './support.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const db = testDatabase(testConfig());
const harness = controlHarness(db);
const { fixtures, allow, create } = harness;
afterAll(async () => {
  await harness.cleanup();
  await db.destroy();
});

const sitemapCandidates = (urls: string[]) =>
  urls.map((url) => {
    const admission = classifyUrlAdmission(url);
    return candidate(admission, {
      url: admission.url!,
      hash: admission.hash,
      sourceKind: 'sitemap',
    });
  });

describe('pages the period’s fetch allowance left out', () => {
  const storedCrawl = (crawlId: string) =>
    db.selectFrom('site_crawls').selectAll().where('id', '=', crawlId).executeTakeFirstOrThrow();
  const cutOf = async (crawlId: string) =>
    (await crawlProjection(db, await storedCrawl(crawlId))).allowance_cut;

  it.each([
    { plan: 50, fetches: 3, found: ['/a', '/b'], cut: null },
    {
      plan: 50,
      fetches: 3,
      found: ['/a', '/b', '/c'],
      cut: { page_limit: 3, tracked_pages: null },
    },
    { plan: 3, fetches: 9, found: ['/a', '/b', '/c'], cut: null },
  ])(
    'tracking $plan with $fetches fetches left, names the cut only when it left pages out',
    async (given) => {
      const tenant = await fixtures.tenant({ websiteUrl: 'https://example.test/' });
      await allow(tenant, given.plan, given.fetches);
      const crawl = await create(tenant);
      const items = sitemapCandidates(given.found.map((path) => `https://example.test${path}`));
      await db.transaction().execute((trx) => fillTrackedSet(trx, crawl, items));
      expect(await cutOf(crawl.id)).toEqual(given.cut);
    },
  );

  it('counts the tracked pages, not every address found', async () => {
    const seed = await fixtures.crawl();
    const pages = [];
    for (const path of ['/', '/a', '/z']) pages.push(await fixtures.page(seed, path, {}));
    await fixtures.monitor(
      seed,
      pages.map((page) => page.id),
    );
    await db
      .updateTable('site_crawls')
      .set({ status: 'completed', discovery_status: 'completed' })
      .where('id', '=', seed.crawlId)
      .execute();
    await allow(seed, 50, 2);
    const crawl = await create(seed);
    await db
      .updateTable('site_crawls')
      .set({ discovered_url_count: 61 })
      .where('id', '=', crawl.id)
      .execute();
    expect(await cutOf(crawl.id)).toEqual({ page_limit: 2, tracked_pages: 3 });
    const stored = await storedCrawl(crawl.id);
    expect(await trackingEnded(db, stored)).toBe(true);
    const undisclosed = { ...record(stored.configuration), count_disclosure: false };
    const hidden = await crawlProjection(db, { ...stored, configuration: undisclosed });
    expect(hidden.allowance_cut).toBeNull();
  });
});

describe('tracked-set fill', () => {
  it('fills tracked pages in share order, never re-picks one, and fits the set to the plan limit', async () => {
    const tenant = await fixtures.tenant({ websiteUrl: 'https://example.test/' });
    await allow(tenant, 3);
    const crawl = await create(tenant);
    const fill = (paths: string[]) =>
      db.transaction().execute(async (trx) => {
        const items = sitemapCandidates(paths.map((path) => `https://example.test${path}`));
        return (await fillTrackedSet(trx, crawl, items)).map(({ item }) => item.url);
      });
    const fit = (limit: number) =>
      fitTrackedSet(db, { workspaceId: tenant.workspaceId, projectId: tenant.projectId }, limit, {
        releaseSample: true,
      });
    const tracked = async () =>
      (
        await db
          .selectFrom('monitored_site_urls as m')
          .innerJoin('site_urls as u', 'u.id', 'm.site_url_id')
          .select(['u.normalized_url', 'm.fill_order', 'm.active', 'm.deselected_at'])
          .where('m.project_id', '=', tenant.projectId)
          .orderBy('m.fill_order')
          .execute()
      ).map((row) => [
        row.normalized_url.slice('https://example.test'.length),
        row.fill_order,
        row.active,
        row.deselected_at !== null,
      ]);

    expect(await fill(['/blog/x', '/about', '/products/a'])).toEqual([
      'https://example.test/products/a',
      'https://example.test/blog/x',
    ]);
    await fit(2);
    expect(await tracked()).toEqual([
      ['/', 0, true, false],
      ['/products/a', 1, true, false],
      ['/blog/x', 2, false, true],
    ]);
    expect(await fill(['/about', '/blog/x'])).toEqual(['https://example.test/about']);
    await fit(3);
    expect(await tracked()).toEqual([
      ['/', 0, true, false],
      ['/products/a', 1, true, false],
      ['/blog/x', 2, true, false],
      ['/about', 3, false, true],
    ]);
  });

  it('shares the tracked allowance across page types so a dominant type cannot take it all', async () => {
    const tenant = await fixtures.tenant({ websiteUrl: 'https://example.test/' });
    await allow(tenant, 61);
    const crawl = await create(tenant);
    const paths = (prefix: string, count: number) =>
      Array.from({ length: count }, (_, index) => `https://example.test/${prefix}/${index}`);
    const items = sitemapCandidates([
      ...paths('store', 500),
      ...paths('products', 20),
      ...paths('blog', 10),
      ...paths('faq', 5),
    ]);
    const joined = await db.transaction().execute((trx) => fillTrackedSet(trx, crawl, items));
    const kinds = Map.groupBy(joined, ({ item }) => item.valueKind);
    expect(Object.fromEntries([...kinds].map(([kind, rows]) => [kind, rows.length]))).toEqual({
      product: 20,
      local: 25,
      article: 10,
      faq: 5,
    });
    expect(
      joined
        .slice(0, 4)
        .map(({ item }) => item.valueKind)
        .toSorted(),
    ).toEqual(['article', 'faq', 'local', 'product']);
  });

  it('fills a full sitemap’s worth of tracked pages past the bind-parameter limit', async () => {
    const tenant = await fixtures.tenant({ websiteUrl: 'https://example.test/' });
    await allow(tenant, 5001);
    const crawl = await create(tenant);
    const items = sitemapCandidates(
      Array.from({ length: 5000 }, (_, index) => `https://example.test/products/p${index}`),
    );
    const joined = await db.transaction().execute((trx) => fillTrackedSet(trx, crawl, items));
    expect(joined).toHaveLength(5000);
    const active = await db
      .selectFrom('monitored_site_urls')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('project_id', '=', tenant.projectId)
      .where('active', '=', true)
      .executeTakeFirstOrThrow();
    expect(Number(active.count)).toBe(5001);
  });
});
