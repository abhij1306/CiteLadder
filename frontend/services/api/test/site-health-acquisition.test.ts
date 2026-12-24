import { sql } from 'kysely';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { policy } from '../src/config.ts';
import { record } from '../src/db/json.ts';
import { setLogSink } from '../src/logging.ts';
import { FetchError } from '../src/safe-fetch.ts';
import { admitSample, candidate, lockRuntime } from '../src/site-health/frontier.ts';
import { listedFillOrder, orderedUnique } from '../src/site-health/tracked-set.ts';
import { crawlCoverage, valueKindCoverage } from '../src/site-health/coverage.ts';
import { crawlCadences } from '../src/site-health/refresh-cadence.ts';
import { runSiteSetup, setupSettings } from '../src/site-health/site-setup-task.ts';
import { runSiteTask } from '../src/site-health/site-task.ts';
import { classifyUrlAdmission } from '../src/site-health/url-admission.ts';
import { canonicalIdentity } from '../src/site-health/url-identity.ts';
import { SiteHealthWorker } from '../src/workers/site-health-worker.ts';
import { acquisitionHarness, mapOf, url, type MapCall } from './site-health-acquisition-support.ts';
import { SiteFixtures, type SiteSeed } from './site-health-fixtures.ts';
import { testDatabase } from './support.ts';

const db = testDatabase();
const fixtures = new SiteFixtures(db);
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

const {
  crawl,
  queued,
  worker,
  lease,
  run,
  task,
  tasks,
  crawlRow,
  urlRow,
  memberships,
  observations,
  entries,
} = acquisitionHarness(db, fixtures);

describe('site setup', () => {
  const robots = {
    body: 'User-agent: GPTBot\nDisallow: /\n\nUser-agent: *\nAllow: /\n\nSitemap: https://example.test/index.xml\n',
    contentType: 'text/plain',
  };
  const urlset = (...paths: string[]) => ({
    contentType: 'application/xml',
    body: `<urlset>${paths.map((path) => `<url><loc>${path}</loc></url>`).join('')}</urlset>`,
  });
  const runnerOf = (site: SiteHealthWorker) => ({
    db,
    owner: site.owner,
    queue: site.queue,
    fetcher: site.fetcher,
    mapSite: site.mapSite,
    settings: site.settings,
    cadence: crawlCadences(site.settings.scoreRefresh),
  });
  const plainRobots = { body: 'User-agent: *\n', contentType: 'text/plain' };

  it('publishes robots, AI-crawler stance and llms.txt, then counts the sitemap and tracks its pages', async () => {
    const seed = await crawl({ discovery: 'pending', config: { automatic_monitor_limit: 5 } });
    const setup = await queued(seed, 'site_setup');
    const requests: string[] = [];
    const mapCalls: MapCall[] = [];
    await run(
      worker(
        {
          '/robots.txt': robots,
          '/llms.txt': { body: '# Example', contentType: 'text/markdown' },
          '/index.xml': {
            contentType: 'application/xml',
            body: '<sitemapindex><sitemap><loc>https://example.test/product-sitemap.xml</loc></sitemap></sitemapindex>',
            onFetch: async () => {
              const initial = await crawlRow(seed);
              expect(initial.robots_snapshot_id).not.toBeNull();
              expect(record(initial.site_facts).robots).toMatchObject({
                bots: expect.arrayContaining([
                  expect.objectContaining({
                    label: 'GPTBot',
                    root_access: 'disallowed',
                    policy: 'unknown',
                  }),
                ]),
              });
            },
          },
          '/product-sitemap.xml': {
            contentType: 'application/xml',
            body: `<urlset><url><loc>${url('/a')}</loc><lastmod>2026-09-01</lastmod></url><url><loc>${url('/cart')}</loc><lastmod>2026-09-02</lastmod></url><url><loc>https://other.test/b</loc></url><url><loc>${url('/a')}</loc></url></urlset>`,
          },
        },
        requests,
        mapOf([url('/b')], mapCalls),
      ),
      setup,
    );
    expect(await task(setup)).toMatchObject({ status: 'succeeded', attempt_count: 1 });
    expect(mapCalls).toEqual([]);
    const facts = record((await crawlRow(seed)).site_facts);
    expect(record(facts.robots)).toMatchObject({
      fetched: true,
      status: 'fetched',
      status_code: 200,
      sitemaps: [url('/index.xml')],
    });
    expect(record(facts.robots).bots).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: 'GPTBot',
          root_access: 'disallowed',
          policy: 'all_disallowed',
          evaluated_url_count: 2,
        }),
        expect.objectContaining({
          label: 'ClaudeBot',
          root_access: 'allowed',
          policy: 'all_allowed',
        }),
      ]),
    );
    expect(facts.llms_txt).toMatchObject({ fetched: true, present: true, status_code: 200 });
    expect(facts.sitemap).toEqual({
      fetched: true,
      file_count: 2,
      discovered_count: 1,
      discovered_complete: true,
      limit_reached: false,
      unread_count: 0,
      invalid_count: 0,
      invalid_documents: [],
    });
    expect(requests[0]).toBe('/robots.txt');
    expect(requests.slice(1, 4).toSorted()).toEqual(['/', '/llms.txt', '/robots.txt']);
    expect(requests.slice(4)).toEqual(['/index.xml', '/product-sitemap.xml']);
    expect(facts.http_origin).toEqual({
      state: 'answered',
      url: 'http://example.test/',
      status_code: 404,
      first_location: '',
      final_url: 'http://example.test/',
      final_status_code: 404,
    });
    expect(await observations(seed)).toEqual([{ observed_url: url('/a'), source_kind: 'sitemap' }]);
    expect(await entries(seed)).toEqual([
      { listed_url: url('/a'), lastmod: '2026-09-01', declared_kind: 'product' },
    ]);
    expect((await tasks(seed, 'analyze')).map((row) => row.requested_url)).toEqual([url('/a')]);
    expect((await memberships(seed)).map((row) => row.normalized_url)).toEqual([url('/a')]);
    expect(await crawlRow(seed)).toMatchObject({
      admitted_url_count: 1,
      discovered_url_count: 1,
      discovery_status: 'completed',
    });
  });

  it('queues tracked pages with their sitemap entries before saving the rest of the inventory, and counts a lower bound at the ceiling', async () => {
    const seed = await crawl({ discovery: 'pending', config: { automatic_monitor_limit: 2 } });
    const setup = await queued(seed, 'site_setup');
    const site = worker({
      '/robots.txt': robots,
      '/index.xml': urlset(
        url('/products/manual.pdf'),
        url('/blog/x'),
        url('/about'),
        url('/products/a'),
        url('/c'),
      ),
    });
    await lease(setup, site.owner);
    await runSiteTask(runnerOf(site), await task(setup), {
      kind: 'acquire',
      run: (ctx, claimed) => {
        return runSiteSetup(ctx, claimed, { ...setupSettings({}), maxSiteUrls: 4 });
      },
    });
    expect(record(record((await crawlRow(seed)).site_facts).sitemap)).toMatchObject({
      discovered_count: 4,
      discovered_complete: false,
      limit_reached: true,
      unread_count: 0,
    });
    expect(await crawlRow(seed)).toMatchObject({ discovered_url_count: 4, admitted_url_count: 4 });
    expect((await memberships(seed)).map((row) => row.normalized_url)).toEqual([
      url('/blog/x'),
      url('/products/a'),
    ]);
    const listed = [url('/about'), url('/blog/x'), url('/products/a'), url('/products/manual.pdf')];
    expect((await observations(seed)).map((row) => row.observed_url)).toEqual(listed);
    expect((await entries(seed)).map((row) => row.listed_url)).toEqual(listed);
    const { rows: commits } = await sql<{ listed_url: string; entry: string; analyze: string }>`
      select e.listed_url, e.xmin::text as entry, t.xmin::text as analyze
      from site_sitemap_entries e
      left join site_crawl_tasks t on t.crawl_id = e.crawl_id and t.site_url_id = e.site_url_id
        and t.task_kind = 'analyze'
      where e.crawl_id = ${seed.crawlId}
      order by e.listed_url`.execute(db);
    const tracked = commits.filter((row) => row.analyze !== null);
    expect(tracked.map((row) => row.listed_url)).toEqual([url('/blog/x'), url('/products/a')]);
    for (const row of tracked) expect(row.entry).toBe(row.analyze);
    const lastTracked = Math.max(...tracked.map((row) => Number(row.analyze)));
    expect(
      commits.filter((row) => row.analyze === null && Number(row.entry) <= lastTracked),
    ).toEqual([]);
    expect((await crawlCoverage(db, await crawlRow(seed))).evidence).toMatchObject({
      reasons: ['sitemap_limit_reached', 'tracked_pages_below_site'],
      sitemap: { discovered: 4, limitReached: true, unreadDocuments: 0, tracked: 2 },
    });
  });

  it.each(['sitemap', 'map'] as const)(
    'covers a site whose %s lists a document it never reads, not one with an unread page',
    async (source) => {
      const coverage = async (other: string) => {
        const seed = await crawl({ discovery: 'pending', config: { automatic_monitor_limit: 1 } });
        const setup = await queued(seed, 'site_setup');
        const listed = [url('/products/a'), url(other)];
        const site =
          source === 'sitemap'
            ? worker({ '/robots.txt': robots, '/index.xml': urlset(...listed) })
            : worker({ '/robots.txt': plainRobots }, [], mapOf(listed, []));
        await run(site, setup);
        return (await crawlCoverage(db, await crawlRow(seed))).state;
      };
      expect(await coverage('/agents.md')).toBe('complete');
      expect(await coverage('/about')).toBe('partial');
    },
  );

  it('ends a sitemap walk at its time limit and reports the listing as partial', async () => {
    const seed = await crawl({ discovery: 'pending', config: { automatic_monitor_limit: 2 } });
    const setup = await queued(seed, 'site_setup');
    const site = worker({
      '/robots.txt': robots,
      '/index.xml': {
        body: '',
        onFetch: () => new Promise<void>(() => {}),
      },
    });
    await lease(setup, site.owner);
    await runSiteTask(runnerOf(site), await task(setup), {
      kind: 'acquire',
      run: (ctx, claimed) =>
        runSiteSetup(ctx, claimed, { ...setupSettings({}), walkSeconds: 0.05 }),
    });
    expect((await task(setup)).status).toBe('succeeded');
    expect(record(record((await crawlRow(seed)).site_facts).sitemap)).toMatchObject({
      discovered_complete: false,
      limit_reached: true,
      unread_count: 0,
    });
  });

  it('records a sitemap entry for a URL the crawl already observed without rewriting it', async () => {
    const seed = await crawl({ discovery: 'pending', config: { automatic_monitor_limit: 5 } });
    const root = await fixtures.page(seed, '/', {}, { observed: true });
    await fixtures.monitor(seed, [root.id]);
    const setup = await queued(seed, 'site_setup');
    await run(
      worker({
        '/robots.txt': { body: 'User-agent: *\n', contentType: 'text/plain' },
        '/sitemap.xml': {
          contentType: 'application/xml',
          body: `<urlset><url><loc>${url('/')}</loc><lastmod>2026-10-01</lastmod></url><url><loc>${url('/a')}</loc></url></urlset>`,
        },
      }),
      setup,
    );
    expect(await observations(seed)).toEqual([
      { observed_url: url('/'), source_kind: 'link' },
      { observed_url: url('/a'), source_kind: 'sitemap' },
    ]);
    expect(await entries(seed)).toEqual([
      { listed_url: url('/'), lastmod: '2026-10-01', declared_kind: null },
      { listed_url: url('/a'), lastmod: null, declared_kind: null },
    ]);
    expect(await urlRow(seed, '/')).toMatchObject({ latest_source_kind: 'root' });
  });

  it('lists a site without sitemap URLs through one provider map and tracks its pages in fill order', async () => {
    const seed = await crawl({ discovery: 'pending', config: { automatic_monitor_limit: 2 } });
    const setup = await queued(seed, 'site_setup');
    const calls: MapCall[] = [];
    const listed = [url('/about'), url('/products/a'), url('/blog/x'), url('/cart')];
    const site = worker(
      { '/robots.txt': plainRobots },
      [],
      mapOf([...listed, 'https://other.test/p'], calls),
    );
    await run(site, setup);
    expect(calls).toEqual([{ origin: 'https://example.test', sitemap: 'skip', limit: 100_000 }]);
    const row = await crawlRow(seed);
    expect(record(row.site_facts).url_map).toEqual({
      state: 'mapped',
      provider: 'nimble',
      provider_version: 'nimble-map-v2',
      url_count: 3,
      partial: false,
    });
    expect(row).toMatchObject({
      discovery_status: 'completed',
      discovered_url_count: 3,
      admitted_url_count: 3,
    });
    expect(await observations(seed)).toEqual([
      { observed_url: url('/about'), source_kind: 'map' },
      { observed_url: url('/blog/x'), source_kind: 'map' },
      { observed_url: url('/products/a'), source_kind: 'map' },
    ]);
    expect(await entries(seed)).toEqual([]);
    expect((await memberships(seed)).map((member) => member.normalized_url)).toEqual([
      url('/blog/x'),
      url('/products/a'),
    ]);
    expect((await tasks(seed, 'analyze')).map((item) => item.requested_url)).toEqual([
      url('/blog/x'),
      url('/products/a'),
    ]);
    expect(await crawlCoverage(db, row)).toMatchObject({
      state: 'partial',
      evidence: {
        reasons: ['tracked_pages_below_site'],
        url_map: { failed: false, partial: false, discovered: 3, tracked: 2 },
      },
    });
  });

  it('completes discovery as partial with nothing listed when the provider map fails', async () => {
    const seed = await crawl({ discovery: 'pending', config: { automatic_monitor_limit: 5 } });
    const setup = await queued(seed, 'site_setup');
    const records: Record<string, unknown>[] = [];
    const restore = setLogSink((line) => records.push(JSON.parse(line) as Record<string, unknown>));
    try {
      await run(worker({ '/robots.txt': plainRobots }), setup);
    } finally {
      setLogSink(restore);
    }
    const row = await crawlRow(seed);
    expect(record(row.site_facts).url_map).toEqual({
      state: 'failed',
      provider: 'nimble',
      provider_version: 'nimble-map-v2',
      error: 'web_map_unavailable',
    });
    expect(row).toMatchObject({ discovery_status: 'completed', discovered_url_count: 0 });
    expect(await observations(seed)).toEqual([]);
    expect(records.filter((entry) => entry.event === 'site_health_url_map_failed')).toEqual([
      expect.objectContaining({ map_error: 'web_map_unavailable', crawl_id: seed.crawlId }),
    ]);
    expect(await crawlCoverage(db, row)).toMatchObject({
      state: 'partial',
      evidence: { reasons: ['url_map_failed'] },
    });
  });

  it('admits a sample from the provider map up to the workspace allowance and closes discovery', async () => {
    const seed = await crawl({ sample: true }, { monitored: 0, sample: 2 });
    const setup = await queued(seed, 'site_setup');
    const calls: MapCall[] = [];
    const site = worker(
      { '/robots.txt': plainRobots },
      [],
      mapOf([url('/a'), url('/b'), url('/c')], calls),
    );
    await run(site, setup);
    expect(calls).toEqual([{ origin: 'https://example.test', sitemap: 'skip', limit: 200 }]);
    expect((await memberships(seed)).map((row) => row.selection_source)).toEqual([
      'free_sample',
      'free_sample',
    ]);
    expect(await tasks(seed, 'analyze')).toHaveLength(2);
    expect((await observations(seed)).map((row) => row.source_kind)).toEqual(['map', 'map', 'map']);
    expect(await crawlRow(seed)).toMatchObject({
      discovery_status: 'sample_completed',
      discovered_url_count: 3,
      admitted_url_count: 3,
    });
  });

  it('bounds the walk by its ceilings and domain, keeps an oversized document unread, and skips llms.txt for a sample', async () => {
    const seed = await crawl({ sample: true });
    const setup = await queued(seed, 'site_setup');
    const requests: string[] = [];
    await run(worker({ '/robots.txt': robots }, requests), setup);
    const facts = record((await crawlRow(seed)).site_facts);
    expect(facts.llms_txt).toMatchObject({ fetched: false, url: url('/llms.txt') });
    expect(facts.sitemap).toEqual({ fetched: false, file_count: 0 });
    expect(requests).toEqual(['/robots.txt', '/robots.txt', '/']);

    const full = await crawl();
    const resumed = await queued(full, 'site_setup');
    const walkedPaths: string[] = [];
    const site = worker(
      {
        '/index.xml': {
          contentType: 'application/xml',
          body: `<sitemapindex>${[
            url('/s1.xml'),
            'https://other.test/s4.xml',
            url('/s2.xml'),
            url('/s3.xml'),
          ]
            .map((loc) => `<sitemap><loc>${loc}</loc></sitemap>`)
            .join('')}</sitemapindex>`,
        },
        '/s2.xml': urlset(...Array.from({ length: 20 }, (_, index) => url(`/p${index}`))),
        '/s3.xml': urlset(url('/z')),
      },
      walkedPaths,
    );
    await db
      .updateTable('site_crawls')
      .set({
        site_facts: JSON.stringify({
          robots: { sitemaps: [url('/index.xml')] },
          sitemap: { fetched: false, file_count: 0, pending: true },
        }),
      })
      .where('id', '=', full.crawlId)
      .execute();
    await lease(resumed, site.owner);
    await runSiteTask(runnerOf(site), await task(resumed), {
      kind: 'acquire',
      run: (ctx, claimed) => {
        const settings = setupSettings({});
        return runSiteSetup(ctx, claimed, {
          ...settings,
          concurrency: 1,
          maxDocuments: 3,
          sitemap: { ...settings.sitemap, maxDecodedBytes: 400 },
        });
      },
    });
    const walked = record((await crawlRow(full)).site_facts);
    expect(walkedPaths).toEqual(['/robots.txt', '/index.xml', '/s1.xml', '/s2.xml']);
    expect(walked.sitemap).toEqual({
      fetched: true,
      file_count: 1,
      discovered_count: 0,
      discovered_complete: false,
      limit_reached: true,
      unread_count: 2,
      invalid_count: 0,
      invalid_documents: [],
    });
  });

  it('records an unreachable llms.txt as not fetched and logs why it failed', async () => {
    const seed = await crawl();
    const setup = await queued(seed, 'site_setup');
    const records: Record<string, unknown>[] = [];
    const restore = setLogSink((line) => records.push(JSON.parse(line) as Record<string, unknown>));
    try {
      await run(
        worker({
          '/robots.txt': robots,
          '/llms.txt': {
            onFetch: async () => {
              throw new FetchError('connect_timeout');
            },
          },
        }),
        setup,
      );
    } finally {
      setLogSink(restore);
    }
    const facts = record((await crawlRow(seed)).site_facts);
    expect(facts.llms_txt).toMatchObject({ fetched: false, present: false, status_code: null });
    expect(records.filter((entry) => entry.event === 'site_health_document_fetch_failed')).toEqual([
      expect.objectContaining({
        phase: 'llms_txt',
        error_class: 'FetchError',
        error_code: 'connect_timeout',
        elapsed_ms: expect.any(Number),
      }),
    ]);
  });

  it('stores a site and a page whose text holds characters the database refuses', async () => {
    const seed = await crawl({ discovery: 'pending', config: { automatic_monitor_limit: 1 } });
    const setup = await queued(seed, 'site_setup');
    const page = {
      body: `<title>Shoes</title><main><h1>${'x'.repeat(511)}\u{1F600}</h1>
        <a href="mailto:a%00b@example.test">Write to us</a>
        <script type="application/ld+json">{"@type":"Product","name":"Trail\\u0000 shoe"}</script></main>`,
    };
    const site = worker({
      '/robots.txt': {
        body: `User-agent: *\nDisallow: /a\0b\nSitemap: ${url('/s\0.xml')}\nSitemap: ${url('/index.xml')}\n`,
        contentType: 'text/plain',
      },
      '/index.xml': urlset(url('/shoes')),
      '/shoes': page,
    });
    await run(site, setup);
    const analyze = (await tasks(seed, 'analyze'))[0]!.id;
    await run(site, analyze);
    expect(await task(setup)).toMatchObject({ status: 'succeeded', attempt_count: 1 });
    expect(await task(analyze)).toMatchObject({ status: 'succeeded', attempt_count: 1 });
    const { normalized_facts } = await db
      .selectFrom('site_fetch_artifacts')
      .select('normalized_facts')
      .where('task_id', '=', analyze)
      .executeTakeFirstOrThrow();
    const facts = record(normalized_facts);
    expect(facts.contact_points).toEqual([
      expect.objectContaining({ channel: 'email', value: 'ab@example.test' }),
    ]);
    expect(record(facts.headings).h1_texts).toEqual([`${'x'.repeat(511)}\uFFFD`]);
    expect(JSON.stringify(facts.structured_data)).toContain('Trail shoe');
  });

  it('preserves an overlong sitemap declaration without fetching a truncated URL', async () => {
    const declared = url(`/${'a'.repeat(policy.site_health.crawl.max_url_chars)}.xml`);
    const seed = await crawl();
    const setup = await queued(seed, 'site_setup');
    const requests: string[] = [];
    await run(
      worker(
        { '/robots.txt': { ...robots, body: `User-agent: *\nSitemap: ${declared}\n` } },
        requests,
      ),
      setup,
    );
    const facts = record((await crawlRow(seed)).site_facts);
    expect(record(facts.robots).sitemaps).toEqual([declared]);
    expect(requests[0]).toBe('/robots.txt');
    expect(requests.slice(1).toSorted()).toEqual(['/', '/llms.txt', '/robots.txt']);
    expect(facts.sitemap).toMatchObject({ fetched: false, file_count: 0, discovered_count: 0 });
  });
});

describe('sample admission', () => {
  it('folds storefront quick-view and search-tracking params into the page they decorate', () => {
    const page = canonicalIdentity('https://shop.example/products/net');
    for (const decorated of [
      'https://shop.example/products/net?qv=wtOxjLNNI',
      'https://shop.example/products/net?_pos=1&_psq=net&_ss=e&_v=1.0&_sid=abc',
      'https://shop.example/products/net?srsltid=AfmBOo',
    ])
      expect(canonicalIdentity(decorated)).toEqual(page);
    expect(canonicalIdentity('https://shop.example/products/net?page=2').url).toBe(
      'https://shop.example/products/net?page=2',
    );
  });

  const candidates = (paths: string[]) =>
    paths.map((path) => {
      const admission = classifyUrlAdmission(url(path));
      return candidate(admission, {
        url: admission.url ?? url(path),
        hash: admission.hash || canonicalIdentity(url(path)).hash,
        sourceKind: 'map',
      });
    });
  const twinOf = (item: ReturnType<typeof candidates>[number]) => {
    const wwwUrl = item.url.replace('://', '://www.');
    return { ...item, url: wwwUrl, hash: canonicalIdentity(wwwUrl).hash };
  };
  const admit = (seed: SiteSeed, paths: string[] | ReturnType<typeof candidates>) =>
    db.transaction().execute(async (trx) => {
      const live = await trx
        .selectFrom('site_crawls')
        .selectAll()
        .where('id', '=', seed.crawlId)
        .executeTakeFirstOrThrow();
      const runtime = await lockRuntime(trx, seed.workspaceId);
      const items = paths.map((path) => (typeof path === 'string' ? candidates([path])[0]! : path));
      const result = await admitSample(trx, live, items, runtime);
      await trx
        .updateTable('site_crawls')
        .set((eb) => ({ admitted_url_count: eb('admitted_url_count', '+', result.admitted) }))
        .where('id', '=', seed.crawlId)
        .execute();
      return result;
    });

  it('spends the sample allowance only on a new activation, and reactivates a released URL', async () => {
    const seed = await crawl({ sample: true }, { monitored: 0, sample: 10 });
    await admit(seed, ['/page']);
    await admit(seed, ['/page']);
    expect(await memberships(seed)).toEqual([
      { normalized_url: url('/page'), active: true, selection_source: 'free_sample' },
    ]);
    await db
      .updateTable('monitored_site_urls')
      .set({ active: false })
      .where('project_id', '=', seed.projectId)
      .execute();
    await admit(seed, ['/page']);
    expect(await memberships(seed)).toEqual([
      { normalized_url: url('/page'), active: true, selection_source: 'free_sample' },
    ]);
  });

  it('admits a batch in a fixed number of statements, whatever its size', async () => {
    const statements = async (count: number) => {
      const seed = await crawl({ sample: true, config: { automatic_monitor_limit: count } });
      const paths = Array.from({ length: count }, (_, index) => `/page-${index}`);
      return db.transaction().execute(async (trx) => {
        const live = await trx
          .selectFrom('site_crawls')
          .selectAll()
          .where('id', '=', seed.crawlId)
          .executeTakeFirstOrThrow();
        const runtime = await lockRuntime(trx, seed.workspaceId);
        const executor = trx.getExecutor();
        const spy = vi.spyOn(executor, 'executeQuery');
        try {
          const result = await admitSample(trx, live, candidates(paths), runtime);
          expect(result.admitted).toBe(count);
          return spy.mock.calls.length;
        } finally {
          spy.mockRestore();
        }
      });
    };
    expect(await statements(40)).toBe(await statements(4));
  });

  it('orders by value tier then URL hash, whatever the listing order, and keeps one www/apex twin', () => {
    const pages = candidates(['/blog/x', '/about', '/products/a', '/page-1', '/page-2']);
    const order = (items: typeof pages) => orderedUnique(items).map((item) => item.url);
    const reversed = pages.toReversed();
    const [first, second] = [canonicalIdentity(url('/page-1')), canonicalIdentity(url('/page-2'))];
    const others = first.hash < second.hash ? [first.url, second.url] : [second.url, first.url];
    expect(order(pages)).toEqual([url('/products/a'), url('/about'), url('/blog/x'), ...others]);
    expect(order(reversed)).toEqual(order(pages));
    const twin = candidates(['/page-0'])[0]!;
    expect(orderedUnique([twin, twinOf(twin)])).toHaveLength(1);
  });

  it('fills the tracked set with one of two www/apex twins, and with both of two other pages', async () => {
    const [guide, other] = candidates(['/guide', '/other']);
    const filled = async (...items: ReturnType<typeof candidates>) =>
      (await listedFillOrder(items, new AbortController().signal)).length;
    expect(await filled(guide!, other!)).toBe(2);
    expect(await filled(guide!, twinOf(guide!))).toBe(1);
    expect(await filled(guide!, twinOf(other!))).toBe(2);
  });

  it('samples one www/apex twin per crawl', async () => {
    const [apex] = candidates(['/guide']);
    const sample = await crawl({ sample: true, config: { automatic_monitor_limit: 0 } });
    expect((await admit(sample, [apex!])).admitted).toBe(1);
    expect((await admit(sample, [twinOf(apex!)])).admitted).toBe(0);
  });

  it('reports found and analyzed pages per value tier, and the expected tiers it never found', async () => {
    const seed = await crawl({ sample: true, config: { automatic_monitor_limit: 0 } });
    await admit(seed, ['/products/a', '/products/b', '/about-us']);
    const live = await db
      .selectFrom('site_crawls')
      .selectAll()
      .where('id', '=', seed.crawlId)
      .executeTakeFirstOrThrow();
    expect(await valueKindCoverage(db, live)).toEqual([
      { kind: 'product', found: 2, analyzed: 0 },
      { kind: 'pricing', found: 0, analyzed: 0 },
      { kind: 'about_contact', found: 1, analyzed: 0 },
    ]);
    const empty = await crawl({ sample: true, config: { automatic_monitor_limit: 0 } });
    expect(await valueKindCoverage(db, await crawlRow(empty))).toEqual([]);
  });

  it('never admits a hard-excluded or out-of-scope candidate', async () => {
    const seed = await crawl({ sample: true, config: { automatic_monitor_limit: 5 } });
    const result = await admit(seed, ['/checkout', '/cart']);
    expect(result.admitted).toBe(0);
    expect(await tasks(seed, 'analyze')).toEqual([]);
    expect((await admit(seed, ['/guide'])).admitted).toBe(1);
  });
});
