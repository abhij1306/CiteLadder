/**
 * The combined transaction lock DAG (architecture.md) at the real PostgreSQL
 * boundary: Site Health controls, crawl admission and worker publication take
 * their locks in one order, so their interleavings wait instead of
 * deadlocking.
 */
import { randomUUID } from 'node:crypto';
import { Kysely, PostgresDialect, sql } from 'kysely';
import pg from 'pg';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { subjectXactLock } from '../src/db/advisory-lock.ts';
import { poolOptions, type Database } from '../src/db/database.ts';
import { SiteHealthWorker } from '../src/workers/site-health-worker.ts';
import type { DB } from '../src/generated/db-schema.ts';
import { SITE_HEALTH_LANE, TaskQueue, type SiteTask } from '../src/queue/task-queue.ts';
import { cancelCrawl } from '../src/site-health/controls.ts';
import { lockRuntime } from '../src/site-health/frontier.ts';
import { admissionRuntime, createCrawl } from '../src/site-health/planner.ts';
import { reconcileCrawl } from '../src/site-health/lifecycle.ts';
import { rerunPage } from '../src/site-health/selection.ts';
import { cancelTask, commitTask } from '../src/site-health/site-task.ts';
import { loadCrawl } from '../src/site-health/reads/crawl.ts';
import { catalogItems, issueSummary, unfilteredIssues } from '../src/site-health/reads/issues.ts';
import { siteWorkerSettings } from '../src/site-health/runtime.ts';
import { canonicalIdentity } from '../src/site-health/url-identity.ts';
import { SiteFixtures, type SiteSeed } from './site-health-fixtures.ts';
import { testConfig, testDatabase } from './support.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const config = testConfig();
const db = testDatabase(config);
const fixtures = new SiteFixtures(db);

const statements: string[] = [];
let afterStatement: ((statement: string) => Promise<void>) | null = null;
const logged: Database = new Kysely<DB>({
  dialect: new PostgresDialect({ pool: new pg.Pool(poolOptions(config)) }),
  log: async (event) => {
    if (event.level !== 'query') return;
    statements.push(event.query.sql);
    await afterStatement?.(event.query.sql);
  },
});

afterEach(() => vi.unstubAllEnvs());
afterAll(async () => {
  await fixtures.cleanup();
  await logged.destroy();
  await db.destroy();
});

const RANK = ['project', 'runtime', 'membership', 'crawl', 'profile'] as const;
const TABLE_LOCKS: Record<string, string> = {
  projects: 'project',
  workspace_site_health_runtime: 'runtime',
  monitored_site_urls: 'membership',
  site_crawls: 'crawl',
  site_health_profiles: 'profile',
};

function lockOf(statement: string) {
  const locking = /\bfor (?:update|no key update)\b/u.test(statement);
  const upsert = /^insert into "(workspace_site_health_runtime|site_health_profiles)"/u.exec(
    statement,
  );
  if (upsert) return TABLE_LOCKS[upsert[1]!]!;
  if (!locking) return null;
  const table = /\bfrom "(\w+)"/u.exec(statement)?.[1] ?? 'unknown';
  return TABLE_LOCKS[table] ?? table;
}

async function lockOrder(work: (trx: Database) => Promise<unknown>) {
  statements.length = 0;
  await logged.transaction().execute(work);
  const order: string[] = [];
  for (const statement of statements) {
    const lock = lockOf(statement);
    if (lock && !order.includes(lock)) order.push(lock);
  }
  const ranks = order.map((lock) => RANK.indexOf(lock as (typeof RANK)[number]));
  expect(ranks.every((rank, index) => rank >= 0 && rank >= (ranks[index - 1] ?? 0))).toBe(true);
  return order;
}

async function monitoredCrawl(limit: number) {
  const seed = await fixtures.crawl('running');
  vi.stubEnv('SITE_HEALTH_MONITORED_URL_LIMIT', String(limit));
  const page = await fixtures.page(seed, '/a', {}, { observed: true });
  await fixtures.monitor(seed, [page.id]);
  await db.transaction().execute((trx) => admissionRuntime(trx, seed.workspaceId));
  return { seed, page };
}

async function backendPid(trx: Database) {
  const result = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx);
  return result.rows[0]!.pid;
}

async function blocksAnother(pid: number) {
  await vi.waitFor(
    async () => {
      const blocked = await sql<{ waiting: boolean }>`select exists (
        select 1 from pg_stat_activity where ${pid} = any(pg_blocking_pids(pid))
      ) as waiting`.execute(db);
      expect(blocked.rows[0]!.waiting).toBe(true);
    },
    { timeout: 5000, interval: 20 },
  );
}

function foundUrl(seed: SiteSeed, path: string) {
  const identity = canonicalIdentity(path, seed.root);
  const now = new Date();
  return {
    id: randomUUID(),
    workspace_id: seed.workspaceId,
    project_id: seed.projectId,
    url_hash: identity.hash,
    normalized_url: identity.url,
    display_url: identity.url,
    host: 'example.test',
    item_kind: 'page',
    corpus_disposition: 'eligible',
    disposition_reason: '',
    disposition_version: 'fixture',
    first_seen_at: now,
    last_seen_at: now,
    first_seen_crawl_id: seed.crawlId,
    last_seen_crawl_id: seed.crawlId,
    latest_content_type: 'text/html',
    latest_source_kind: 'link',
    latest_title: '',
  };
}

describe('Site Health lock order', () => {
  it('refuses a page rerun during a discover commit without waiting on its locks', async () => {
    const { seed, page } = await monitoredCrawl(1);
    const worker = await db.startTransaction().execute();
    try {
      await lockRuntime(worker, seed.workspaceId);
      await worker.insertInto('site_urls').values(foundUrl(seed, '/found')).execute();
      await expect(
        db
          .transaction()
          .execute((trx) => rerunPage(trx, seed.workspaceId, seed.projectId, page.id)),
      ).rejects.toMatchObject({ status: 409, code: 'crawl_already_active' });
      const crawl = await worker
        .selectFrom('site_crawls')
        .select('id')
        .where('id', '=', seed.crawlId)
        .forNoKeyUpdate()
        .executeTakeFirstOrThrow();
      expect(crawl.id).toBe(seed.crawlId);
      await worker.commit().execute();
    } finally {
      if (!worker.isCommitted) await worker.rollback().execute();
    }
  });

  it('takes every admission and control lock in DAG order', async () => {
    const { seed, page } = await monitoredCrawl(2);
    const stopAll = () =>
      db
        .updateTable('site_crawls')
        .set({ status: 'cancelled' })
        .where('project_id', '=', seed.projectId)
        .execute();
    await stopAll();
    expect(
      await lockOrder((trx) => rerunPage(trx, seed.workspaceId, seed.projectId, page.id)),
    ).toEqual(['project', 'runtime', 'membership', 'crawl', 'profile']);
    await stopAll();
    expect(
      await lockOrder((trx) => createCrawl(trx, seed.workspaceId, { project_id: seed.projectId })),
    ).toEqual(['project', 'runtime', 'membership', 'profile']);
  });

  it('lets page commits share the crawl lock, while Stop waits for them and stops the next', async () => {
    const seed = await fixtures.crawl('running');
    const owner = 'share-fence';
    const [first, second, third] = await Promise.all(
      ['/a', '/b', '/c'].map(async (path) => leased(await fixtures.analyzable(seed, path), owner)),
    );
    const ctx = {
      db,
      owner,
      queue: new TaskQueue(db, SITE_HEALTH_LANE, { leaseTtlSeconds: 60 }),
      signal: new AbortController().signal,
    };
    const order: string[] = [];
    const released = Promise.withResolvers<void>();
    const holding = Promise.withResolvers<number>();
    const open = commitTask(ctx, first!, async (trx, lock) => {
      await lock('share');
      holding.resolve(await backendPid(trx));
      await released.promise;
    }).then((committed) => order.push(`first:${committed}`));
    const pid = await holding.promise;
    try {
      expect(await commitTask(ctx, second!, async (_trx, lock) => void (await lock('share')))).toBe(
        true,
      );
      const stop = cancelCrawl(db, seed.workspaceId, seed.crawlId).then(() => order.push('stop'));
      await blocksAnother(pid);
      released.resolve();
      await Promise.all([open, stop]);
    } finally {
      released.resolve();
      await open;
    }
    expect(await commitTask(ctx, third!, async (_trx, lock) => void (await lock('share')))).toBe(
      false,
    );
    expect(order).toEqual(['first:true', 'stop']);
  });

  it('renews a lease while its task commit holds the crawl and task locks', async () => {
    const seed = await fixtures.crawl('running');
    const owner = 'commit-heartbeat';
    const task = await leased(await fixtures.analyzable(seed, '/a'), owner);
    const queue = new TaskQueue(db, SITE_HEALTH_LANE, { leaseTtlSeconds: 60 });
    const ctx = { db, owner, queue, signal: new AbortController().signal };
    const renewed: boolean[] = [];
    const committed = await commitTask(ctx, task, async (_trx, lock) => {
      await lock();
      renewed.push(await queue.heartbeat(task.id, owner, task.workspace_id, task.attempt_count));
    });
    expect([committed, ...renewed]).toEqual([true, true]);
  });

  it('ignores a cancel from an earlier attempt by the same owner while the current attempt commits', async () => {
    const seed = await fixtures.crawl('running');
    const owner = 'stale-cancel';
    const task = await leased(await fixtures.analyzable(seed, '/a'), owner);
    const status = async () =>
      (
        await db
          .selectFrom('site_crawl_tasks')
          .select('status')
          .where('id', '=', task.id)
          .executeTakeFirstOrThrow()
      ).status;
    await cancelTask(db, { ...task, attempt_count: task.attempt_count - 1 }, owner);
    const afterStale = await status();
    await cancelTask(db, task, owner);
    expect([afterStale, await status()]).toEqual(['leased', 'cancelled']);
  });

  it('assesses a crawl again under its lock when a crawl write lands after the reconcile read it', async () => {
    const seed = await fixtures.crawl('running');
    await db
      .updateTable('site_crawls')
      .set({ discovery_status: 'running', analysis_status: 'running', discovered_url_count: 0 })
      .where('id', '=', seed.crawlId)
      .execute();
    const setup = await fixtures.task(seed, 'site_setup');
    await fixtures.analyzable(seed, '/a');
    const writer = await db.startTransaction().execute();
    try {
      await lockedCrawl(writer, seed);
      const reconcile = reconcileCrawl(db, seed.workspaceId, seed.crawlId, { refreshScore: false });
      await blocksAnother(await backendPid(writer));
      await writer
        .updateTable('site_crawl_tasks')
        .set({ status: 'succeeded', completed_at: new Date() })
        .where('id', '=', setup)
        .execute();
      await writer
        .updateTable('site_crawls')
        .set({ discovered_url_count: 1, updated_at: new Date() })
        .where('id', '=', seed.crawlId)
        .execute();
      await writer.commit().execute();
      await reconcile;
    } finally {
      if (!writer.isCommitted) await writer.rollback().execute();
    }
    const crawl = await db
      .selectFrom('site_crawls')
      .select(['discovery_status', 'analysis_status'])
      .where('id', '=', seed.crawlId)
      .executeTakeFirstOrThrow();
    expect(crawl).toEqual({ discovery_status: 'completed', analysis_status: 'running' });
  });

  it('recounts a stopped crawl under its lock, so a task settling meanwhile is not counted running', async () => {
    const seed = await fixtures.crawl('running');
    const page = await leased(await fixtures.analyzable(seed, '/a'), 'stop-recount');
    await db
      .updateTable('site_crawls')
      .set({ status: 'cancelled', completed_at: new Date() })
      .where('id', '=', seed.crawlId)
      .execute();
    const running = async () => {
      const row = await db
        .selectFrom('site_crawls')
        .select(sql<number>`(terminal_counters ->> 'running')::int`.as('running'))
        .where('id', '=', seed.crawlId)
        .executeTakeFirstOrThrow();
      return row.running;
    };
    await reconcileCrawl(db, seed.workspaceId, seed.crawlId);
    expect(await running()).toBe(1);
    const writer = await db.startTransaction().execute();
    try {
      await lockedCrawl(writer, seed);
      const reconcile = reconcileCrawl(db, seed.workspaceId, seed.crawlId);
      await blocksAnother(await backendPid(writer));
      await writer
        .updateTable('site_crawl_tasks')
        .set({ status: 'cancelled', completed_at: new Date() })
        .where('id', '=', page.id)
        .execute();
      await writer.commit().execute();
      await reconcile;
    } finally {
      if (!writer.isCommitted) await writer.rollback().execute();
    }
    expect(await running()).toBe(0);
  });

  it('computes the architecture issue catalog outside the crawl and issue-state locks, reading the page view once', async () => {
    const seed = await fixtures.crawl();
    const settings = { ...siteWorkerSettings({}), concurrency: 1 };
    await fixtures.snapshot(seed, 'complete');
    await fixtures.page(seed, '/', {});
    await fixtures.page(seed, '/orphan/product', {});
    await fixtures.task(seed, 'link_metrics');
    expect(await fixtures.worker(seed, { settings }).runOnce()).toBe(1);
    const taken: string[] = [];
    afterStatement = async (statement) => {
      if (taken.length || !statement.includes('as audited(crawl_id, site_url_id)')) return;
      taken.push(
        await db.transaction().execute(async (trx) => {
          await sql`set local lock_timeout = '500ms'`.execute(trx);
          await lockedCrawl(trx, seed);
          await subjectXactLock(trx, `site-issue-states:${seed.workspaceId}:${seed.projectId}`);
          return 'crawl and issue-state locks';
        }),
      );
    };
    statements.length = 0;
    const worker = new SiteHealthWorker(logged, {
      settings,
      taskScope: { workspaceId: seed.workspaceId, crawlId: seed.crawlId },
    });
    try {
      expect(await worker.runOnce()).toBe(1);
    } finally {
      afterStatement = null;
    }
    expect(taken).toEqual(['crawl and issue-state locks']);
    let depth = 0;
    const catalogDepths = new Set<number>();
    for (const statement of statements) {
      if (statement === 'begin') depth += 1;
      else if (statement === 'commit' || statement === 'rollback') depth -= 1;
      else if (statement.includes('as audited(crawl_id, site_url_id)')) catalogDepths.add(depth);
    }
    expect([...catalogDepths]).toEqual([0]);
    const start = statements.findIndex((statement) =>
      statement.includes('select v.crawl_id, v.site_url_id from ('),
    );
    const end = statements.findIndex((statement) =>
      statement.startsWith('insert into "site_issue_catalogs"'),
    );
    const pageViews = statements
      .slice(start, end)
      .join('\n')
      .split('select distinct on (v.site_url_id) v.site_url_id, v.crawl_id, v.analysis_id').length;
    expect([start < end, pageViews - 1]).toEqual([true, 1]);
    const crawl = await loadCrawl(db, seed.workspaceId, seed.crawlId);
    const inline = { crawl, filters: unfilteredIssues() };
    const persisted = await db
      .selectFrom('site_issue_catalogs')
      .select(['items', 'summary'])
      .where('crawl_id', '=', seed.crawlId)
      .executeTakeFirstOrThrow();
    const items = await catalogItems(db, inline);
    expect(items.map((item) => item.rule_id)).toContain('architecture.orphan_pages');
    expect(persisted).toEqual({ items, summary: await issueSummary(db, inline) });
    const task = await db
      .selectFrom('site_crawl_tasks')
      .select('status')
      .where('crawl_id', '=', seed.crawlId)
      .where('task_kind', '=', 'architecture')
      .executeTakeFirstOrThrow();
    expect(task.status).toBe('succeeded');
  });
});

function leased(page: { taskId: string }, owner: string): Promise<SiteTask> {
  return db
    .updateTable('site_crawl_tasks')
    .set({ status: 'leased', lease_owner: owner, lease_expires_at: new Date(Date.now() + 60_000) })
    .where('id', '=', page.taskId)
    .returningAll()
    .executeTakeFirstOrThrow();
}

function lockedCrawl(trx: Database, seed: SiteSeed) {
  return trx
    .selectFrom('site_crawls')
    .select('id')
    .where('workspace_id', '=', seed.workspaceId)
    .where('id', '=', seed.crawlId)
    .forNoKeyUpdate()
    .executeTakeFirstOrThrow();
}
