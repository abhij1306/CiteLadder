import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, expect, it, vi } from 'vitest';

import { policy } from '../src/config.ts';
import * as lifecycle from '../src/site-health/lifecycle.ts';
import { InterpretationTimeoutError } from '../src/site-health/analysis/off-thread.ts';
import { SitePageFetcher, siteFetchSettings } from '../src/site-health/page-fetch.ts';
import { siteWorkerSettings } from '../src/site-health/runtime.ts';
import { loadScope, startCrawl } from '../src/site-health/site-task.ts';
import { MarkupLimitError } from '../src/web-evidence/html.ts';
import { SiteHealthWorker } from '../src/workers/site-health-worker.ts';
import { WorkerMemoryLimitError } from '../src/workers/compute-thread.ts';
import { recordedSite, SiteFixtures, type SiteSeed } from './site-health-fixtures.ts';
import { databaseFault, requestOutside, testDatabase } from './support.ts';

const db = testDatabase();
const fixtures = new SiteFixtures(db);
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

const codes = policy.site_health.page_analysis.acquisition.error_codes;
const settings = {
  ...siteWorkerSettings({}),
  concurrency: 1,
  retryBase: 30,
  retryMax: 300,
  retryJitter: 0,
};
const fetcher = new SitePageFetcher(
  db,
  recordedSite({
    '/flaky': { status: 503 },
    '/page': { body: '<html><head><title>Page</title></head><body>Hi</body></html>' },
  }),
  siteFetchSettings({
    SITE_HEALTH_PER_HOST_DELAY_SECONDS: '0',
    SITE_HEALTH_DEFAULT_CRAWL_DELAY_SECONDS: '0',
  }),
);
const row = (id: string) =>
  db.selectFrom('site_crawl_tasks').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
function lease(id: string, owner: string, attempts: number) {
  return db
    .updateTable('site_crawl_tasks')
    .set({
      status: 'running',
      lease_owner: owner,
      lease_expires_at: new Date(Date.now() + 60_000),
      attempt_count: attempts,
      max_attempts: 10,
    })
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();
}
async function runningCrawl(): Promise<SiteSeed> {
  const seed = await fixtures.crawl('running');
  await db
    .updateTable('site_crawls')
    .set({ completed_at: null, analysis_status: 'running' })
    .where('id', '=', seed.crawlId)
    .execute();
  return seed;
}
const delay = (task: { available_at: Date }, before: number) =>
  Math.round((task.available_at.getTime() - before) / 1000);

it.each([
  [0, 30],
  [1, 60],
  [4, 300],
])(
  'backs off a thrown error and a returned failure alike after %i spent attempts',
  async (spent, seconds) => {
    const seed = await runningCrawl();
    const returned = (await fixtures.analyzable(seed, '/flaky')).taskId;
    const thrown = await fixtures.task(seed, 'link_metrics');
    const worker = new SiteHealthWorker(db, {
      owner: 'runner-test',
      settings,
      fetcher,
      executors: {
        link_metrics: async () => {
          throw new Error('metrics failed');
        },
      },
    });
    const before = Date.now();
    await worker.execute(await lease(returned, worker.owner, spent));
    await worker.execute(await lease(thrown, worker.owner, spent));

    const [failed, crashed] = [await row(returned), await row(thrown)];
    expect(
      [failed, crashed].map((task) => [task.status, task.attempt_count, delay(task, before)]),
    ).toEqual([
      ['retry_wait', spent + 1, seconds],
      ['retry_wait', spent + 1, seconds],
    ]);
    expect([failed.error_code, crashed.error_code, crashed.error_detail]).toEqual([
      codes.http_5xx,
      'task_failed',
      'metrics failed',
    ]);
  },
);

it.each([
  ['a capped computation', 'memory_limit', new WorkerMemoryLimitError('192 MB memory')],
  ['page markup', 'memory_limit', new MarkupLimitError()],
  [
    'page interpretation',
    'memory_limit',
    Object.assign(new Error('worker OOM'), { code: 'ERR_WORKER_OUT_OF_MEMORY' }),
  ],
  ['page interpretation time', 'analysis_timeout', new InterpretationTimeoutError()],
])(
  'fails a task whose %s passed its limit on the first attempt, without a retry',
  async (_, code, error) => {
    const seed = await runningCrawl();
    const id = await fixtures.task(seed, 'link_metrics');
    const worker = new SiteHealthWorker(db, {
      owner: 'runner-test',
      settings,
      fetcher,
      executors: {
        link_metrics: async () => {
          throw error;
        },
      },
    });
    await worker.execute(await lease(id, worker.owner, 0));
    const task = await row(id);
    expect([task.status, task.attempt_count, task.error_code]).toEqual(['failed', 1, code]);
  },
);

it.each([
  ['keeps the last attempt of a task through a database fault of ours', false],
  ['spends the last attempt on a database fault after a provider request', true],
])('%s', async (_, asked) => {
  const seed = await runningCrawl();
  const id = await fixtures.task(seed, 'link_metrics');
  const worker = new SiteHealthWorker(db, {
    owner: 'runner-test',
    settings,
    fetcher,
    executors: {
      link_metrics: async () => {
        if (asked) await requestOutside();
        throw databaseFault('53300');
      },
    },
  });
  await worker.execute(await lease(id, worker.owner, 9));
  const task = await row(id);
  expect([task.status, task.attempt_count, task.lease_owner]).toEqual(
    asked ? ['failed', 10, null] : ['queued', 9, null],
  );
  if (!asked) expect(task.available_at.getTime()).toBeGreaterThan(Date.now() + 20_000);
});

it('fences a task whose lease was reclaimed while it ran: the old owner settles nothing', async () => {
  const seed = await runningCrawl();
  const id = await fixtures.task(seed, 'link_metrics');
  const worker = new SiteHealthWorker(db, {
    owner: 'stale-owner',
    settings,
    executors: {
      link_metrics: async (trx, crawl) => {
        await db
          .updateTable('site_crawl_tasks')
          .set({ lease_owner: 'next-owner', attempt_count: 1 })
          .where('id', '=', id)
          .execute();
        await trx
          .updateTable('site_crawls')
          .set({ analyzed_url_count: 99 })
          .where('id', '=', crawl.id)
          .execute();
      },
    },
  });
  const analyzed = () =>
    db
      .selectFrom('site_crawls')
      .select('analyzed_url_count')
      .where('id', '=', seed.crawlId)
      .executeTakeFirstOrThrow();
  await db
    .updateTable('site_crawls')
    .set({ analyzed_url_count: 7 })
    .where('id', '=', seed.crawlId)
    .execute();
  await worker.execute(await lease(id, worker.owner, 0));

  expect(await row(id)).toMatchObject({
    status: 'running',
    lease_owner: 'next-owner',
    attempt_count: 1,
    completed_at: null,
  });
  expect(await analyzed()).toEqual({ analyzed_url_count: 7 });
  await db
    .updateTable('site_crawl_tasks')
    .set({ status: 'cancelled' })
    .where('id', '=', id)
    .execute();
});

const reclaimedBySameOwner = () => ({
  attempt_count: 1,
  heartbeat_at: new Date('2026-01-01T00:00:00Z'),
  lease_expires_at: new Date(Date.now() + 60_000),
});
const cancel = (...ids: string[]) =>
  db.updateTable('site_crawl_tasks').set({ status: 'cancelled' }).where('id', 'in', ids).execute();

it('stops renewing a lease the same owner re-claimed at the next attempt', async () => {
  const seed = await runningCrawl();
  const id = await fixtures.task(seed, 'link_metrics');
  const reclaimed = reclaimedBySameOwner();
  const worker = new SiteHealthWorker(db, {
    owner: 'same-owner',
    settings: { ...settings, heartbeat: 0.05 },
    executors: {
      link_metrics: async () => {
        await db.updateTable('site_crawl_tasks').set(reclaimed).where('id', '=', id).execute();
        await sleep(400);
      },
    },
  });
  await worker.execute(await lease(id, worker.owner, 0));

  expect(await row(id)).toMatchObject({
    status: 'running',
    lease_owner: 'same-owner',
    ...reclaimed,
  });
  await cancel(id);
});

it('never starts a stale claim once the same owner re-claimed the next attempt', async () => {
  const seed = await runningCrawl();
  const id = await fixtures.task(seed, 'link_metrics');
  const worker = new SiteHealthWorker(db, {
    owner: 'same-owner',
    settings,
    executors: { link_metrics: async () => undefined },
  });
  const stale = await lease(id, worker.owner, 0);
  const reclaimed = reclaimedBySameOwner();
  await db.updateTable('site_crawl_tasks').set(reclaimed).where('id', '=', id).execute();
  await worker.execute(stale);

  expect(await row(id)).toMatchObject({
    status: 'running',
    lease_owner: 'same-owner',
    ...reclaimed,
  });
  await cancel(id);
});

it('lets a stale analyze slot of the same owner write nothing to the live claim', async () => {
  const seed = await runningCrawl();
  const page = await fixtures.analyzable(seed, '/page');
  const worker = new SiteHealthWorker(db, { owner: 'same-owner', settings, fetcher });
  const stale = await lease(page.taskId, worker.owner, 0);
  const reclaimed = reclaimedBySameOwner();
  await db.updateTable('site_crawl_tasks').set(reclaimed).where('id', '=', page.taskId).execute();
  await worker.execute(stale);
  expect(await row(page.taskId)).toMatchObject({
    status: 'running',
    classification_expected: false,
    ...reclaimed,
  });

  await worker.execute(await row(page.taskId));
  expect(await row(page.taskId)).toMatchObject({
    status: 'succeeded',
    classification_expected: true,
    attempt_count: 2,
  });
});

it('leaves the live claim untouched when a stale claim of the same owner defers it', async () => {
  const seed = await runningCrawl();
  await db
    .updateTable('site_crawls')
    .set({ site_facts: null })
    .where('id', '=', seed.crawlId)
    .execute();
  const root = await fixtures.analyzable(seed, '/');
  const setup = await fixtures.task(seed, 'site_setup');
  const worker = new SiteHealthWorker(db, { owner: 'same-owner', settings, fetcher });
  const stale = await lease(root.taskId, worker.owner, 0);
  const reclaimed = reclaimedBySameOwner();
  await db.updateTable('site_crawl_tasks').set(reclaimed).where('id', '=', root.taskId).execute();
  await worker.execute(stale);

  expect(await row(root.taskId)).toMatchObject({
    status: 'running',
    lease_owner: 'same-owner',
    ...reclaimed,
  });
  await cancel(root.taskId, setup);
});

it('starts a queued crawl for its first task, and cancels the task when Stop got there first', async () => {
  const seed = await fixtures.crawl('queued');
  const first = await fixtures.analyzable(seed, '/first');
  const second = await fixtures.analyzable(seed, '/second');
  const ctx = { db, owner: 'start-owner' };
  const loaded = async (id: string) => {
    const scope = await loadScope(db, await lease(id, ctx.owner, 0));
    if (!scope) throw new Error('task not found');
    return scope;
  };
  const stale = await loaded(second.taskId);

  const started = await startCrawl(ctx, await loaded(first.taskId));
  expect([started?.crawl.status, started?.crawl.started_at === null]).toEqual(['running', false]);

  await db
    .updateTable('site_crawls')
    .set({ status: 'cancelled' })
    .where('id', '=', seed.crawlId)
    .execute();
  expect(await startCrawl(ctx, stale)).toBeNull();
  expect((await row(second.taskId)).status).toBe('cancelled');
});

it('keeps a slot for other workspaces while one workspace holds its own tasks open', async () => {
  const [slow, quick] = [await runningCrawl(), await runningCrawl()];
  const slowTasks = [await fixtures.task(slow), await fixtures.task(slow)];
  const quickTasks = [await fixtures.task(quick), await fixtures.task(quick)];
  let release: () => void = () => undefined;
  const quickDone = new Promise<void>((resolve) => {
    release = resolve;
  });
  let left = quickTasks.length;
  const worker = new SiteHealthWorker(db, {
    settings,
    fetcher,
    upkeep: false,
    executors: {
      link_metrics: async (_trx, crawl) => {
        if (crawl.id === slow.crawlId) await quickDone;
        else if (crawl.id === quick.crawlId && --left === 0) release();
      },
    },
  });
  await worker.drain(2);
  const statuses = await Promise.all(
    [...slowTasks, ...quickTasks].map(async (id) => (await row(id)).status),
  );
  expect(new Set(statuses)).toEqual(new Set(['succeeded']));
});

it('starts work that arrives or falls due while one long task holds a slot, and claims only then', async () => {
  const [slow, quick] = [await runningCrawl(), await runningCrawl()];
  const [held, later] = [await fixtures.task(slow), await fixtures.task(quick)];
  await db
    .updateTable('site_crawl_tasks')
    .set({ available_at: new Date(Date.now() + 700) })
    .where('id', '=', later)
    .execute();
  let release: () => void = () => undefined;
  const othersDone = new Promise<void>((resolve) => {
    release = resolve;
  });
  let arrived = '';
  let left = 2;
  const worker = new SiteHealthWorker(db, {
    settings: { ...settings, poll: 0.1 },
    fetcher,
    upkeep: false,
    executors: {
      link_metrics: async (_trx, crawl) => {
        if (crawl.id === slow.crawlId) {
          arrived = await fixtures.task(quick);
          await othersDone;
        } else if (crawl.id === quick.crawlId && --left === 0) release();
      },
    },
  });
  const claim = worker.queue.claim.bind(worker.queue);
  const claimed: number[] = [];
  vi.spyOn(worker.queue, 'claim').mockImplementation(async (options) => {
    const tasks = await claim(options);
    claimed.push(tasks.length);
    return tasks;
  });
  await worker.drain(8);
  const empty = claimed.filter((count) => count === 0);
  expect(empty.length).toBeLessThanOrEqual(claimed.length - empty.length);
  const statuses = await Promise.all(
    [held, later, arrived].map(async (id) => (await row(id)).status),
  );
  expect(statuses).toEqual(['succeeded', 'succeeded', 'succeeded']);
});

it('gives a page a later turn instead of holding a slot through its site’s crawl delay', async () => {
  const seed = await runningCrawl();
  const pages = [
    (await fixtures.analyzable(seed, '/page')).taskId,
    (await fixtures.analyzable(seed, '/flaky')).taskId,
  ];
  const paced = new SitePageFetcher(
    db,
    recordedSite({
      '/robots.txt': { body: 'User-agent: *\nCrawl-delay: 20', contentType: 'text/plain' },
      '/page': { body: '<html><head><title>Page</title></head><body>Hi</body></html>' },
    }),
    siteFetchSettings({ SITE_HEALTH_PER_HOST_DELAY_SECONDS: '0' }),
  );
  const worker = new SiteHealthWorker(db, { owner: 'runner-test', settings, fetcher: paced });
  const before = Date.now();
  for (const id of pages) await worker.execute(await lease(id, worker.owner, 0)); // NOSONAR
  const [first, second] = [await row(pages[0]!), await row(pages[1]!)];
  expect(first.status).toBe('succeeded');
  expect([second.status, second.attempt_count, second.lease_owner]).toEqual(['queued', 0, null]);
  expect(delay(second, before)).toBeGreaterThanOrEqual(15);
  await cancel(pages[1]!);
});

it('claims a task that recovery put back while an empty claim was still running', async () => {
  const seed = await fixtures.crawl();
  const id = await fixtures.task(seed);
  await lease(id, 'dead-worker', 0);
  await db
    .updateTable('site_crawl_tasks')
    .set({ lease_expires_at: new Date(Date.now() - 1000) })
    .where('id', '=', id)
    .execute();
  const claimRead = Promise.withResolvers<void>();
  const upkeepEnded = Promise.withResolvers<void>();
  const reconcile = vi.spyOn(lifecycle, 'reconcileCrawl').mockImplementation(async () => {
    upkeepEnded.resolve();
  });
  const worker = new SiteHealthWorker(db, {
    settings,
    taskScope: seed,
    executors: { link_metrics: async () => {} },
  });
  const recover = worker.recoverLeases.bind(worker);
  vi.spyOn(worker, 'recoverLeases').mockImplementation(async () => {
    await claimRead.promise;
    return recover();
  });
  const claim = worker.queue.claim.bind(worker.queue);
  const claims = vi.spyOn(worker.queue, 'claim').mockImplementation(claim);
  claims.mockImplementationOnce(async (options) => {
    const tasks = await claim(options);
    claimRead.resolve();
    await upkeepEnded.promise;
    await new Promise(setImmediate);
    return tasks;
  });
  try {
    expect(await worker.runUntilIdle(new AbortController().signal)).toBe(1);
    expect((await row(id)).status).toBe('succeeded');
    claims.mockClear();
    expect(await worker.runUntilIdle(new AbortController().signal)).toBe(0);
    expect(claims).toHaveBeenCalledTimes(1);
  } finally {
    reconcile.mockRestore();
  }
});
