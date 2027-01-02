import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, expect, it } from 'vitest';

import { policy } from '../src/config.ts';
import { setUpCrawlNow } from '../src/site-health/crawl-start.ts';
import { SitePageFetcher, siteFetchSettings } from '../src/site-health/page-fetch.ts';
import { siteWorkerSettings } from '../src/site-health/runtime.ts';
import type { MapSite } from '../src/web-evidence/url-map.ts';
import { acquisitionHarness, url, urlset } from './site-health-acquisition-support.ts';
import { recordedSite, SiteFixtures, type Served, type SiteSeed } from './site-health-fixtures.ts';
import { testDatabase } from './support.ts';

const db = testDatabase();
const fixtures = new SiteFixtures(db);
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

const { crawl, queued, task, crawlRow, observations, entries, worker, run } = acquisitionHarness(
  db,
  fixtures,
);
const noMap = (): MapSite => async () => {
  throw new Error('web_map_unavailable');
};

async function newCrawl() {
  const seed = await crawl({ discovery: 'pending' });
  await db
    .updateTable('site_crawls')
    .set({ status: 'queued', started_at: null })
    .where('id', '=', seed.crawlId)
    .execute();
  const setup = await queued(seed, 'site_setup');
  await db
    .updateTable('site_crawl_tasks')
    .set({ priority: policy.site_health.crawl.site_setup_priority_boost })
    .where('id', '=', setup)
    .execute();
  return { seed, setup, page: await queued(seed, 'analyze', '/a') };
}

function setUp(seed: SiteSeed, pages: Record<string, Served>, budgetMs?: number) {
  return setUpCrawlNow(
    db,
    { workspace_id: seed.workspaceId, id: seed.crawlId },
    {
      settings: {},
      userId: seed.userId,
      signal: new AbortController().signal,
      budgetMs,
      worker: {
        settings: { ...siteWorkerSettings({}), concurrency: 1 },
        fetcher: new SitePageFetcher(
          db,
          recordedSite(pages),
          siteFetchSettings({
            SITE_HEALTH_PER_HOST_DELAY_SECONDS: '0',
            SITE_HEALTH_DEFAULT_CRAWL_DELAY_SECONDS: '0',
          }),
        ),
        mapSite: noMap,
      },
    },
  );
}

const AMPLE_BUDGET_MS = 60_000;

it('runs a new crawl setup in the request and leaves page tasks to the runner', async () => {
  const { seed, setup, page } = await newCrawl();
  const ran = await setUp(
    seed,
    {
      '/robots.txt': { body: 'User-agent: *\n', contentType: 'text/plain' },
      '/sitemap.xml': urlset(url('/a')),
    },
    AMPLE_BUDGET_MS,
  );
  expect(ran).toBe(1);
  expect(await task(setup)).toMatchObject({ status: 'succeeded', lease_owner: null });
  expect(await task(page)).toMatchObject({ status: 'queued', attempt_count: 0 });
  expect(await crawlRow(seed)).toMatchObject({ status: 'running', discovery_status: 'completed' });
});

it('hands an unfinished setup back to the runner when the budget runs out', async () => {
  const { seed, setup } = await newCrawl();
  await setUp(
    seed,
    {
      '/robots.txt': {
        body: 'User-agent: *\n',
        contentType: 'text/plain',
        onFetch: () => sleep(400),
      },
    },
    50,
  );
  const handed = await task(setup);
  expect(handed).toMatchObject({
    status: 'retry_wait',
    lease_owner: null,
    attempt_count: 0,
    error_code: policy.task_queue.runner_stopped_error,
  });
  expect(handed.available_at).toEqual(handed.updated_at);
  expect((await crawlRow(seed)).site_facts).toBeNull();
});

it('leaves a large sitemap to the runner, which reads all of it', async () => {
  const robots = { body: 'User-agent: *\n', contentType: 'text/plain' };
  const listed = Array.from({ length: 10_001 }, (_, index) => url(`/p${index}`));
  const padded = { ...urlset(url('/a'), url('/b')) };
  padded.body = `${String(padded.body)}<!--${'x'.repeat(4 * 1024 * 1024)}-->`;
  for (const sitemap of [urlset(...listed), padded]) {
    const { seed, setup } = await newCrawl();
    const pages = { '/robots.txt': robots, '/sitemap.xml': sitemap };
    await setUp(seed, pages, AMPLE_BUDGET_MS); // NOSONAR
    expect(await task(setup)).toMatchObject({ status: 'retry_wait', attempt_count: 0 });
    expect(await observations(seed)).toEqual([]);
    if (sitemap !== padded) continue;
    await run(worker(pages), setup); // NOSONAR
    expect(await task(setup)).toMatchObject({ status: 'succeeded' });
    expect((await entries(seed)).map((entry) => entry.listed_url)).toEqual([url('/a'), url('/b')]);
  }
});
