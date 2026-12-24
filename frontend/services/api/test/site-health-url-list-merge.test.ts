import { randomUUID } from 'node:crypto';
import { afterAll, expect, it } from 'vitest';

import { pagesRead } from '../src/ai-traffic/pages.ts';
import { knownUrlsByKind } from '../src/site-health/known-urls.ts';
import { liveScoreSummary } from '../src/site-health/live-score.ts';
import { pages } from '../src/site-health/reads/pages.ts';
import { measurementProjection } from '../src/site-health/score-summary.ts';
import { url } from './site-health-acquisition-support.ts';
import { SiteFixtures, type SiteSeed } from './site-health-fixtures.ts';
import { crawlAt, urlListHarness, type Listed } from './site-health-url-list-support.ts';
import { testDatabase } from './support.ts';

const db = testDatabase();
const fixtures = new SiteFixtures(db);
const { setup, list, firstCrawl, laterCrawl, prune } = urlListHarness(db, fixtures);
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

const range = (prefix: string, count: number, kind: string): Listed[] =>
  Array.from({ length: count }, (_, index) => ({ path: `/${prefix}-${index}`, kind }));

async function audit(
  seed: SiteSeed,
  siteUrlId: string,
  { path, score }: { path: string; score: number },
) {
  const page = await fixtures.page(seed, path, {}, { siteUrlId });
  const outcome = score < 50 ? 'missing' : 'satisfied';
  const evaluation = await fixtures.evaluation(seed, page, 'technical.https', outcome);
  if (score < 50) await fixtures.issue(seed, page, 'technical.https', evaluation);
  await db
    .updateTable('site_issues')
    .set({ is_current: true })
    .where('evaluation_id', '=', evaluation)
    .execute();
  await db
    .updateTable('site_page_analyses')
    .set({
      web_fundamentals_state: 'measured',
      aeo_measurement_state: 'measured',
      web_fundamentals_score: score,
      aeo_readiness_score: score / 2,
      source_evaluation_ids: [evaluation],
    })
    .where('id', '=', page.analysisId)
    .execute();
}

async function visit(seed: SiteSeed, siteUrlId: string) {
  const now = new Date();
  const page = await db
    .selectFrom('site_urls')
    .select(['url_hash', 'normalized_url'])
    .where('id', '=', siteUrlId)
    .executeTakeFirstOrThrow();
  await db
    .insertInto('bot_activity_daily')
    .values({
      id: randomUUID(),
      workspace_id: seed.workspaceId,
      project_id: seed.projectId,
      bot_id: 'openai_oai_searchbot',
      canonical_url: page.normalized_url,
      display_path: new URL(page.normalized_url).pathname,
      folder: '/',
      url_hash: page.url_hash,
      identity: 'exact',
      identity_key: page.url_hash,
      resource_class: 'page',
      reporting_date: now,
      reporting_timezone: 'UTC',
      requests: 3,
      status_code: 200,
      verification: 'verified',
      verification_reasons: JSON.stringify({ verified: 3 }),
      source_batch_ids: JSON.stringify([]),
      formula_version: 'fixture',
      first_seen_at: now,
      last_seen_at: now,
    })
    .execute();
}

async function everyView(seed: SiteSeed) {
  const crawl = await setup.crawlRow(seed);
  const published = await measurementProjection(db, crawl);
  const scope = { workspaceId: seed.workspaceId, projectId: seed.projectId };
  const traffic = await pagesRead(db, scope, { range: '30d', limit: 100 });
  const listed = await pages(db, seed.workspaceId, seed.crawlId, {}, 'url', {
    limit: 100,
    cursor: null,
  });
  return {
    known: Object.fromEntries(await knownUrlsByKind(db, crawl)),
    live: await liveScoreSummary(db, crawl),
    published: { aggregate: published.aggregate, weighting: published.scoreWeighting },
    traffic,
    listed,
  };
}

it('change no score, weight, issue, traffic match or listed page of the latest crawl', async () => {
  const steady = [...range('product', 12, 'product'), ...range('guide', 14, 'article')];
  const oldest = await firstCrawl([]);
  const oldIds = await list(oldest, [...range('retired', 9, 'product'), ...steady]);
  const middle = await laterCrawl(oldest, [...steady, ...range('news', 5, 'article')], crawlAt(15));
  const latest = await laterCrawl(middle, []);
  const rows = steady.map((row, index) => (index % 7 === 0 ? { ...row, kind: '' } : row));
  const ids = await list(latest, [...rows, ...range('event', 3, 'event')]);
  const scores = { '/product-0': 20, '/product-1': 40, '/guide-0': 90, '/guide-1': 80 };
  await fixtures.monitor(
    latest,
    Object.keys(scores).map((path) => ids.get(url(path))!),
  );
  for (const [path, score] of Object.entries(scores))
    await audit(latest, ids.get(url(path))!, { path, score }); // NOSONAR
  for (const path of ['/retired-0', '/retired-1', '/product-2'])
    await visit(latest, oldIds.get(url(path))!); // NOSONAR

  const before = await everyView(latest);
  expect(before.known).toEqual({ article: 19, event: 3, product: 21 });
  expect(before.live?.issue_count).toBe(2);
  expect(before.live?.web_fundamentals_score).toBeCloseTo((21 * 30 + 19 * 85) / 40);
  expect(before.listed.items).toHaveLength(43);
  expect(before.traffic.observed_crawl_coverage.known_pages).toBe(43);

  const { removed } = await prune(latest);

  expect(await everyView(latest)).toEqual(before);
  const left = [await setup.observations(oldest), await setup.observations(middle)];
  expect([removed, left.flat().length]).toEqual([41, 25]);
});
