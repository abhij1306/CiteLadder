import { randomUUID } from 'node:crypto';
import { afterAll, expect, it } from 'vitest';

import { policy } from '../src/config.ts';
import { stopBotBlockedCrawl } from '../src/site-health/lifecycle.ts';
import { persistLiveCounters } from '../src/site-health/terminal-counters.ts';
import { SitePageFetcher, siteFetchSettings } from '../src/site-health/page-fetch.ts';
import { rootFailure } from '../src/site-health/reads/crawl.ts';
import { pages } from '../src/site-health/reads/pages.ts';
import { siteWorkerSettings } from '../src/site-health/runtime.ts';
import { SiteHealthWorker } from '../src/workers/site-health-worker.ts';
import { FinalizeFixtures, type SiteSeed } from './site-health-finalize-fixtures.ts';
import { recordedSite } from './site-health-fixtures.ts';
import { testDatabase } from './support.ts';

const db = testDatabase();
const fixtures = new FinalizeFixtures(db);
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

const { min_attempts: minimum } = policy.site_health.crawl.bot_block_stop;
const CHALLENGE = '<html><title>Just a moment...</title><div id="challenge-platform"></div></html>';

async function running() {
  const seed = await fixtures.crawl('running');
  await db
    .updateTable('site_crawls')
    .set({ analysis_status: 'running', discovered_url_count: 2, completed_at: null })
    .where('id', '=', seed.crawlId)
    .execute();
  return seed;
}
async function settle(seed: SiteSeed, path: string, status: string, error_code: string) {
  const page = await fixtures.analyzable(seed, path);
  await db
    .updateTable('site_crawl_tasks')
    .set({ status, error_code, attempt_count: 1 })
    .where('id', '=', page.taskId)
    .execute();
}
async function crawlWith(blocked: number, settled = minimum) {
  const seed = await running();
  for (let index = 0; index < settled; index++)
    // NOSONAR
    await (index < blocked
      ? settle(seed, `/blocked-${index}`, 'failed', 'bot_blocked')
      : settle(seed, `/served-${index}`, 'succeeded', ''));
  return seed;
}
const task = (id: string) =>
  db.selectFrom('site_crawl_tasks').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
const tasksOf = (id: string, kind: string) =>
  db
    .selectFrom('site_crawl_tasks')
    .selectAll()
    .where('crawl_id', '=', id)
    .where('task_kind', '=', kind)
    .execute();
const crawlRow = (id: string) =>
  db.selectFrom('site_crawls').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
const challengeWorker = (path: string) =>
  new SiteHealthWorker(db, {
    owner: 'bot-block-test',
    settings: { ...siteWorkerSettings({}), concurrency: 1 },
    fetcher: new SitePageFetcher(
      db,
      recordedSite({ [path]: { status: 403, body: CHALLENGE } }),
      siteFetchSettings({ SITE_HEALTH_PER_HOST_DELAY_SECONDS: '0' }),
    ),
  });
const target = (seed: SiteSeed) => ({ workspace_id: seed.workspaceId, crawl_id: seed.crawlId });

async function observe(seed: SiteSeed, siteUrlId: string) {
  const url = await db
    .selectFrom('site_urls')
    .select('normalized_url')
    .where('id', '=', siteUrlId)
    .executeTakeFirstOrThrow();
  await db
    .insertInto('site_url_observations')
    .values({
      id: randomUUID(),
      workspace_id: seed.workspaceId,
      project_id: seed.projectId,
      crawl_id: seed.crawlId,
      site_url_id: siteUrlId,
      source_kind: 'link',
      observed_url: url.normalized_url,
      final_url: url.normalized_url,
      status_code: null,
      content_type: '',
      title: '',
      value_kind: '',
      value_priority: 0,
      created_at: new Date(),
    })
    .execute();
}

it('stops a mostly bot-blocked crawl once, leaving its unfetched pages not measured', async () => {
  const blocked = await crawlWith(minimum - 2);
  const unfetched = await fixtures.analyzable(blocked, '/unfetched');
  const leased = await fixtures.analyzable(blocked, '/in-flight');
  const inFlightWorker = challengeWorker('/in-flight');
  const inFlight = await db
    .updateTable('site_crawl_tasks')
    .set({
      status: 'running',
      lease_owner: inFlightWorker.owner,
      lease_expires_at: new Date(Date.now() + 60_000),
    })
    .where('id', '=', leased.taskId)
    .returningAll()
    .executeTakeFirstOrThrow();
  const served = await crawlWith(minimum / 2);
  const servedPending = await fixtures.analyzable(served, '/pending');

  for (const seed of [blocked, served]) await persistLiveCounters(db, await crawlRow(seed.crawlId));
  const stops = await Promise.all([1, 2, 3].map(() => stopBotBlockedCrawl(db, target(blocked))));
  expect(stops.filter(Boolean)).toHaveLength(1);
  expect(await stopBotBlockedCrawl(db, target(served))).toBe(false);
  expect(await task(servedPending.taskId)).toMatchObject({ status: 'queued' });
  for (const id of [unfetched.taskId, leased.taskId])
    expect(await task(id)).toMatchObject({
      status: 'cancelled',
      error_code: 'crawl_bot_blocked',
      lease_owner: null,
      attempt_count: 0,
    });
  expect(await tasksOf(blocked.crawlId, 'finalize')).toHaveLength(1);
  expect(await fixtures.terminalize(blocked)).toBe(true);
  const crawl = await crawlRow(blocked.crawlId);
  expect(crawl).toMatchObject({
    status: 'failed',
    analysis_status: 'failed',
    analyzed_url_count: 2,
    failed_url_count: minimum - 2,
  });
  expect(crawl.terminal_counters).toMatchObject({ analyzed: 2, queued: 0 });
  const failure = (await rootFailure(db, crawl)).summary;
  expect(failure).toMatchObject({ code: 'bot_blocked', target_url: blocked.root });
  expect(crawl.error_message).toBe(failure?.message);
  await inFlightWorker.execute(inFlight);
  expect(await task(leased.taskId)).toMatchObject({
    status: 'cancelled',
    error_code: 'crawl_bot_blocked',
  });
  expect(await crawlRow(blocked.crawlId)).toMatchObject({
    status: 'failed',
    failed_url_count: minimum - 2,
  });

  const firstBlocked = (await tasksOf(blocked.crawlId, 'analyze')).find(
    (row) => row.status === 'failed',
  )!;
  for (const siteUrlId of [unfetched.siteUrlId, leased.siteUrlId, firstBlocked.site_url_id!])
    await observe(blocked, siteUrlId);
  const listed = await pages(db, blocked.workspaceId, blocked.crawlId, {}, 'url', {
    limit: 100,
    cursor: null,
  });
  const statusOf = (url: string) =>
    listed.items.find(
      (row) => new URL(row.normalized_url).pathname === new URL(url, blocked.root).pathname,
    )?.analysis_status;
  expect([
    statusOf('/unfetched'),
    statusOf('/in-flight'),
    statusOf(firstBlocked.requested_url),
  ]).toEqual(['not_measured', 'not_measured', 'blocked']);
});

it('stops the crawl when a fetched challenge page tips it over the bot-block share', async () => {
  const seed = await crawlWith(minimum - 1, minimum - 1);
  const challenged = await fixtures.analyzable(seed, '/challenged');
  const unfetched = await fixtures.analyzable(seed, '/unfetched');
  const worker = challengeWorker('/challenged');
  const claimed = await db
    .updateTable('site_crawl_tasks')
    .set({
      status: 'running',
      lease_owner: worker.owner,
      lease_expires_at: new Date(Date.now() + 60_000),
    })
    .where('id', '=', challenged.taskId)
    .returningAll()
    .executeTakeFirstOrThrow();
  await worker.execute(claimed);
  expect(await task(challenged.taskId)).toMatchObject({
    status: 'failed',
    error_code: 'bot_blocked',
    attempt_count: 1,
  });
  expect(await task(unfetched.taskId)).toMatchObject({
    status: 'cancelled',
    error_code: 'crawl_bot_blocked',
    attempt_count: 0,
  });
});

it('fails a crawl as bot-blocked when the page that reaches the share was its last open task', async () => {
  const seed = await crawlWith(minimum - 1, minimum + 1);
  const challenged = await fixtures.analyzable(seed, '/challenged');
  const worker = challengeWorker('/challenged');
  const claimed = await db
    .updateTable('site_crawl_tasks')
    .set({
      status: 'running',
      lease_owner: worker.owner,
      lease_expires_at: new Date(Date.now() + 60_000),
    })
    .where('id', '=', challenged.taskId)
    .returningAll()
    .executeTakeFirstOrThrow();
  await worker.execute(claimed);
  expect(await fixtures.terminalize(seed)).toBe(true);
  const crawl = await crawlRow(seed.crawlId);
  expect(crawl).toMatchObject({ status: 'failed', analysis_status: 'failed' });
  expect((await rootFailure(db, crawl)).summary).toMatchObject({
    code: 'bot_blocked',
    message: crawl.error_message,
    target_url: seed.root,
  });
});
