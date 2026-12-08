import { afterAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';

import type { Database } from '../src/db/database.ts';
import { reclaimExpiredLeases, releaseOwnedLeases } from '../src/queue/recovery.ts';
import {
  SITE_HEALTH_LANE,
  TaskQueue,
  type ClaimFilter,
  type Suspects,
} from '../src/queue/task-queue.ts';
import { SiteFixtures, type SiteSeed } from './site-health-fixtures.ts';
import { testDatabase } from './support.ts';

const db = testDatabase();
const fixtures = new SiteFixtures(db);
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

const at = new Date('2026-10-11T08:00:00Z');
const queuedAt = new Date('2026-10-11T07:00:00Z');
const backoff = new Date('2026-10-11T08:05:00Z');
const crawlScope =
  (seed: SiteSeed): ClaimFilter =>
  (column) =>
    sql<boolean>`${column('workspace_id')} = ${seed.workspaceId} and ${column('crawl_id')} = ${seed.crawlId}`;
const scope = (seed: SiteSeed) =>
  sql<boolean>`workspace_id = ${seed.workspaceId} and crawl_id = ${seed.crawlId}`;
const reclaim = (seed: SiteSeed, charge: 0 | 1, database: Database = db) =>
  reclaimExpiredLeases(database, {
    lane: { table: 'site_crawl_tasks', recoveryCharge: charge },
    batchSize: 10,
    at,
    scope: scope(seed),
  });
const row = (id: string) =>
  db
    .selectFrom('site_crawl_tasks')
    .select([
      'status',
      'attempt_count',
      'lease_owner',
      'lease_expires_at',
      'heartbeat_at',
      'available_at',
      'completed_at',
      'error_code',
      'error_detail',
    ])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();

async function expiredTask(attempts: number, error = { code: '', detail: '' }) {
  const seed = await fixtures.crawl('running');
  const id = await fixtures.task(seed, 'link_metrics', { maximum: 2 });
  await db
    .updateTable('site_crawl_tasks')
    .set({
      status: 'running',
      attempt_count: attempts,
      lease_owner: 'dead-worker',
      lease_expires_at: sql<Date>`clock_timestamp() - interval '1 second'`,
      heartbeat_at: sql<Date>`clock_timestamp() - interval '1 minute'`,
      available_at: queuedAt,
      error_code: error.code,
      error_detail: error.detail,
    })
    .where('id', '=', id)
    .execute();
  return { seed, id };
}

const released = { lease_owner: null, lease_expires_at: null, heartbeat_at: null };

describe('expired lease reclaim', () => {
  it.each([
    {
      name: 'a charged reclaim with attempts left retries after the backoff, marked as a crash suspect',
      charge: 1 as const,
      attempts: 0,
      expected: {
        status: 'retry_wait',
        attempt_count: 1,
        available_at: backoff,
        completed_at: null,
        error_code: 'lease_expired',
        error_detail: 'lease expired without a settlement',
      },
    },
    {
      name: 'a charged reclaim at the ceiling fails',
      charge: 1 as const,
      attempts: 1,
      expected: {
        status: 'failed',
        attempt_count: 2,
        available_at: queuedAt,
        completed_at: at,
        error_code: 'max_attempts_exceeded',
        error_detail: 'lease expired after max attempts exhausted',
      },
    },
    {
      name: 'an uncharged reclaim keeps the attempt its claim charged',
      charge: 0 as const,
      attempts: 1,
      expected: {
        status: 'retry_wait',
        attempt_count: 1,
        available_at: backoff,
        completed_at: null,
        error_code: 'lease_expired',
        error_detail: 'lease expired without a settlement',
      },
    },
    {
      name: 'an uncharged reclaim of an exhausted claim fails',
      charge: 0 as const,
      attempts: 2,
      expected: {
        status: 'failed',
        attempt_count: 2,
        available_at: queuedAt,
        completed_at: at,
        error_code: 'max_attempts_exceeded',
        error_detail: 'lease expired after max attempts exhausted',
      },
    },
    {
      name: 'a second expiry in a row fails the task with attempts left',
      charge: 1 as const,
      attempts: 0,
      error: { code: 'lease_expired', detail: 'lease expired without a settlement' },
      expected: {
        status: 'failed',
        attempt_count: 1,
        available_at: queuedAt,
        completed_at: at,
        error_code: 'lease_expired',
        error_detail: 'lease expired twice without a settlement',
      },
    },
  ])('$name', async ({ charge, attempts, expected, ...rest }) => {
    const { seed, id } = await expiredTask(attempts, 'error' in rest ? rest.error : undefined);
    expect(await reclaim(seed, charge)).toEqual([
      {
        id,
        workspace_id: seed.workspaceId,
        status: expected.status,
        attempt_count: expected.attempt_count,
      },
    ]);
    expect(await row(id)).toEqual({ ...released, ...expected });
  });

  it('keeps the error an exhausted task already recorded', async () => {
    const { seed, id } = await expiredTask(1, { code: 'fetch_timeout', detail: 'Timed out' });
    await reclaim(seed, 1);
    expect(await row(id)).toMatchObject({
      status: 'failed',
      error_code: 'fetch_timeout',
      error_detail: 'Timed out',
    });
  });

  it('commits or rolls back with the caller’s transaction', async () => {
    const { seed, id } = await expiredTask(0);
    await expect(
      db.transaction().execute(async (trx) => {
        expect((await reclaim(seed, 1, trx)).map((task) => task.id)).toEqual([id]);
        throw new Error('parent settlement failed');
      }),
    ).rejects.toThrow('parent settlement failed');
    expect(await row(id)).toMatchObject({ status: 'running', attempt_count: 0 });
  });

  it('leaves live leases, locked rows and rows outside the scope', async () => {
    const { seed, id } = await expiredTask(0);
    const live = await fixtures.task(seed, 'link_metrics');
    await db
      .updateTable('site_crawl_tasks')
      .set({
        status: 'running',
        lease_owner: 'live-worker',
        lease_expires_at: sql<Date>`clock_timestamp() + interval '1 minute'`,
      })
      .where('id', '=', live)
      .execute();
    const other = await expiredTask(0);
    await db.transaction().execute(async (trx) => {
      await trx
        .selectFrom('site_crawl_tasks')
        .select('id')
        .where('id', '=', id)
        .forUpdate()
        .execute();
      expect(await reclaim(seed, 1)).toEqual([]);
    });
    expect(await reclaim(seed, 1)).toEqual([
      {
        id,
        workspace_id: seed.workspaceId,
        status: 'retry_wait',
        attempt_count: 1,
      },
    ]);
    expect((await row(live)).status).toBe('running');
    expect((await row(other.id)).status).toBe('running');
  });

  it('reclaims the oldest expired leases first, one batch at a time', async () => {
    const seed = await fixtures.crawl('running');
    const ids = [await fixtures.task(seed), await fixtures.task(seed)];
    for (const [index, id] of ids.entries())
      await db
        .updateTable('site_crawl_tasks')
        .set({
          status: 'leased',
          lease_owner: 'dead-worker',
          lease_expires_at: sql<Date>`clock_timestamp() - ${index + 1} * interval '1 minute'`,
        })
        .where('id', '=', id)
        .execute();
    const batch = () =>
      reclaimExpiredLeases(db, {
        lane: { table: 'site_crawl_tasks', recoveryCharge: 1 },
        batchSize: 1,
        scope: scope(seed),
      });
    expect((await batch()).map((task) => task.id)).toEqual([ids[1]]);
    expect((await batch()).map((task) => task.id)).toEqual([ids[0]]);
    expect(await batch()).toEqual([]);
  });

  it('claims a crash suspect only in a suspects-only claim', async () => {
    const seed = await fixtures.crawl('running');
    const [suspect, plain] = [await fixtures.task(seed), await fixtures.task(seed)];
    await db
      .updateTable('site_crawl_tasks')
      .set({ status: 'retry_wait', error_code: 'lease_expired', available_at: queuedAt })
      .where('id', '=', suspect)
      .execute();
    const queue = new TaskQueue(db, SITE_HEALTH_LANE, { leaseTtlSeconds: 60 });
    const claim = (suspects: Suspects) =>
      queue.claim({ owner: 'worker', suspects, limit: 5, where: crawlScope(seed) });
    expect((await claim('exclude')).map((task) => task.id)).toEqual([plain]);
    expect((await claim('only')).map((task) => task.id)).toEqual([suspect]);
  });

  it('returns only its own owner’s held tasks to the queue without charging an attempt', async () => {
    const seed = await fixtures.crawl('running');
    const [mine, suspect, other, done] = [
      await fixtures.task(seed),
      await fixtures.task(seed),
      await fixtures.task(seed),
      await fixtures.task(seed),
    ];
    const hold = (id: string, owner: string, status: string) =>
      db
        .updateTable('site_crawl_tasks')
        .set({
          status,
          attempt_count: 1,
          lease_owner: owner,
          lease_expires_at: sql<Date>`clock_timestamp() + interval '1 minute'`,
        })
        .where('id', '=', id)
        .execute();
    await hold(mine, 'stopping', 'running');
    await hold(suspect, 'stopping', 'running');
    await db
      .updateTable('site_crawl_tasks')
      .set({ error_code: 'lease_expired' })
      .where('id', '=', suspect)
      .execute();
    await hold(other, 'live', 'running');
    await hold(done, 'stopping', 'succeeded');
    expect(await releaseOwnedLeases(db, SITE_HEALTH_LANE, { owner: 'stopping' })).toBe(2);
    expect(await row(suspect)).toMatchObject({ status: 'retry_wait', error_code: 'lease_expired' });
    expect(await row(mine)).toMatchObject({
      status: 'retry_wait',
      attempt_count: 1,
      lease_owner: null,
      error_code: 'runner_stopped',
    });
    expect((await row(other)).lease_owner).toBe('live');
    expect((await row(done)).status).toBe('succeeded');
  });
});
