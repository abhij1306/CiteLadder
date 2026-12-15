import { sql } from 'kysely';
import pg from 'pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { policy } from '../src/config.ts';
import { GscAccum, sourceFields } from '../src/traffic/accumulators.ts';
import { refreshTrafficSnapshot } from '../src/traffic/snapshot.ts';
import { persist } from '../src/traffic/snapshot-store.ts';
import type { Projection } from '../src/traffic/projection.ts';
import { TaskCancelledError } from '../src/queue/executor.ts';
import type { QueueTask } from '../src/queue/task-queue.ts';
import { persistedSearchPageQuality } from '../src/traffic/search-quality.ts';
import { getPerformanceTable } from '../src/traffic/performance.ts';
import { addDays, inclusiveDays } from '../src/calendar-days.ts';
import { readMigrations } from '../src/cli/schema-migrations.ts';
import { Fixtures, ownerDatabaseUrl, testDatabase } from './support.ts';
import { importSeed, metric, task, tenant, WINDOW, type Tenant } from './traffic-fixtures.ts';

const db = testDatabase(),
  fixtures = new Fixtures(db);
const context = { db, maxAttempts: 3, checkCancelled: async () => {} };
let t: Tenant;
beforeEach(async () => {
  t = await tenant(db, fixtures);
});
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

describe('traffic snapshot totals', () => {
  it('keeps only the top rows by clicks in the Performance table while counting every row', async () => {
    const seed = await importSeed(db, t);
    for (let i = 0; i < 8; i++)
      await metric(db, seed, {
        dataset: 'gsc_query_daily',
        values: [`query ${i}`, WINDOW[1]],
        metrics: { impressions: 100 + i, clicks: i % 4 },
      });
    const previous = policy.traffic.PERFORMANCE_TABLE_MAX_ROWS;
    policy.traffic.PERFORMANCE_TABLE_MAX_ROWS = 3;
    try {
      await refreshTrafficSnapshot(await task(db, t, 'traffic_snapshot_refresh'), context);
      const snapshot = await db
        .selectFrom('traffic_snapshots')
        .select(['id', 'dimension_counts'])
        .where('project_id', '=', t.projectId)
        .where('window_start', '=', sql<Date>`${WINDOW[0]}::date`)
        .where('window_end', '=', sql<Date>`${WINDOW[1]}::date`)
        .where('granularity', '=', 'day')
        .executeTakeFirstOrThrow();
      expect(snapshot.dimension_counts).toMatchObject({ query: 8 });
      const table = await getPerformanceTable(db, {
        workspaceId: t.workspaceId,
        projectId: t.projectId,
        snapshot_id: snapshot.id,
        dimension: 'query',
      });
      expect(table.total_count).toBe(3);
      expect(table.items.map((row) => row.dimension_key).sort()).toEqual([
        'query 3',
        'query 6',
        'query 7',
      ]);
    } finally {
      policy.traffic.PERFORMANCE_TABLE_MAX_ROWS = previous;
    }
  });

  it('migration 0033 empties traffic snapshots and queues the refresh that rebuilds a capped day snapshot', async () => {
    const seed = await importSeed(db, t);
    for (let i = 0; i < 5; i++)
      await metric(db, seed, {
        dataset: 'gsc_query_daily',
        values: [`query ${i}`, WINDOW[1]],
        metrics: { impressions: 100, clicks: i },
      });
    await refreshTrafficSnapshot(await task(db, t, 'traffic_snapshot_refresh'), context);
    const snapshots = () =>
      db
        .selectFrom('traffic_snapshots')
        .select(['id', 'window_start', 'granularity'])
        .where('project_id', '=', t.projectId)
        .execute();
    expect((await snapshots()).length).toBeGreaterThan(0);

    const migration = readMigrations().find((m) => m.version === '0033_traffic_stat_cleanup')!;
    const owner = new pg.Client({ connectionString: ownerDatabaseUrl() });
    await owner.connect();
    let left: unknown[], queued: QueueTask[];
    try {
      await owner.query('begin');
      await owner.query(migration.sql);
      left = (
        await owner.query('select id from traffic_snapshots where project_id = $1', [t.projectId])
      ).rows;
      queued = (
        await owner.query<QueueTask>(
          "select * from analytics_tasks where project_id = $1 and idempotency_key like '%:0033_traffic_stat_cleanup'",
          [t.projectId],
        )
      ).rows;
    } finally {
      await owner.query('rollback');
      await owner.end();
    }
    expect(left).toEqual([]);
    await db.deleteFrom('traffic_snapshots').where('project_id', '=', t.projectId).execute();
    expect(queued.map((row) => [row.task_kind, row.status, row.payload])).toEqual([
      [
        'traffic_snapshot_refresh',
        'queued',
        { window_start: WINDOW[0], window_end: WINDOW[1], source_revision: seed.syncRunId },
      ],
    ]);

    const previous = policy.traffic.PERFORMANCE_TABLE_MAX_ROWS;
    policy.traffic.PERFORMANCE_TABLE_MAX_ROWS = 2;
    try {
      await refreshTrafficSnapshot(queued[0]!, context);
    } finally {
      policy.traffic.PERFORMANCE_TABLE_MAX_ROWS = previous;
    }
    const day = await db
      .selectFrom('traffic_snapshots')
      .select(['id', 'dimension_counts'])
      .where('project_id', '=', t.projectId)
      .where('window_start', '=', sql<Date>`${WINDOW[0]}::date`)
      .where('window_end', '=', sql<Date>`${WINDOW[1]}::date`)
      .where('granularity', '=', 'day')
      .executeTakeFirstOrThrow();
    expect(day.dimension_counts).toMatchObject({ query: 5 });
    const kept = await db
      .selectFrom('performance_dimension_stats')
      .select('dimension_key')
      .where('snapshot_id', '=', day.id)
      .where('dimension', '=', 'query')
      .orderBy('dimension_key')
      .execute();
    expect(kept.map((row) => row.dimension_key)).toEqual(['query 3', 'query 4']);
  });

  it('migration 0034 queues again only the 0033 refreshes that failed on a query timeout', async () => {
    const other = await tenant(db, fixtures);
    const seed = (owner: Tenant, errorCode: string) =>
      db
        .insertInto('analytics_tasks')
        .values({
          id: crypto.randomUUID(),
          workspace_id: owner.workspaceId,
          project_id: owner.projectId,
          task_kind: 'traffic_snapshot_refresh',
          payload: JSON.stringify({ window_start: WINDOW[0], window_end: WINDOW[1] }),
          idempotency_key: `analytics:traffic_snapshot_refresh:${owner.projectId}:0033_traffic_stat_cleanup`,
          status: 'failed',
          priority: 0,
          randomized_position: 0,
          available_at: new Date('2026-12-10T18:41:00Z'),
          attempt_count: 2,
          max_attempts: 3,
          error_code: errorCode,
          error_detail: 'failed',
          created_at: new Date('2026-12-10T18:41:00Z'),
          updated_at: new Date('2026-12-10T18:48:00Z'),
          completed_at: new Date('2026-12-10T18:48:00Z'),
        })
        .execute();
    await seed(t, 'query_timeout');
    await seed(other, 'trial_expired');
    const migration = readMigrations().find((m) => m.version === '0034_traffic_refresh_requeue')!;
    const owner = new pg.Client({ connectionString: ownerDatabaseUrl() });
    await owner.connect();
    let rows: Record<string, unknown>[];
    try {
      await owner.query('begin');
      await owner.query(migration.sql);
      rows = (
        await owner.query(
          `select project_id, status, attempt_count, error_code, completed_at
           from analytics_tasks where project_id = any($1) order by status`,
          [[t.projectId, other.projectId]],
        )
      ).rows;
    } finally {
      await owner.query('rollback');
      await owner.end();
    }
    expect(rows).toEqual([
      {
        project_id: other.projectId,
        status: 'failed',
        attempt_count: 2,
        error_code: 'trial_expired',
        completed_at: new Date('2026-12-10T18:48:00Z'),
      },
      {
        project_id: t.projectId,
        status: 'queued',
        attempt_count: 0,
        error_code: '',
        completed_at: null,
      },
    ]);
  });

  it('projects literal totals and series per grain, and stats once per window on the day grain', async () => {
    const seed = await importSeed(db, t);
    for (const [date, clicks, impressions, position] of [
      ['2026-07-01', 4, 40, 2],
      ['2026-07-14', 9, 60, 4],
      ['2026-07-28', 6, 100, 5],
    ] as const)
      await metric(db, seed, { date, metrics: { clicks, impressions, position } });
    for (const [date, url, clicks] of [
      ['2026-07-14', 'https://example.test/guide', 3],
      ['2026-07-28', 'https://EXAMPLE.test/guide', 2],
    ] as const)
      await metric(db, seed, {
        dataset: 'gsc_page_daily',
        date,
        values: [url, date],
        metrics: { clicks, impressions: 10 * clicks, position: 3 },
      });
    for (const [date, query, clicks] of [
      ['2026-07-27', 'Best Shoes', 2],
      ['2026-07-28', 'best   shoes', 1],
    ] as const)
      await metric(db, seed, {
        dataset: 'gsc_query_daily',
        date,
        values: [query, date],
        metrics: { clicks, impressions: 20, position: 5 },
      });
    for (const [group, sessions] of [
      ['Organic Search', 11],
      ['Direct', 30],
    ] as const)
      await metric(db, seed, {
        dataset: 'ga4_channel_daily',
        date: '2026-07-28',
        values: [group, '2026-07-28'],
        metrics: { sessions, engagedSessions: 2, keyEvents: 1 },
      });
    await refreshTrafficSnapshot(await task(db, t, 'traffic_snapshot_refresh'), context);
    const snapshots = await db
      .selectFrom('traffic_snapshots')
      .select(['id', 'granularity', 'preset_window_days', 'metrics'])
      .select(sql<string>`window_start::text`.as('start'))
      .where('project_id', '=', t.projectId)
      .execute();
    const view = async (start: string, granularity: string, preset: number | null) => {
      const row = snapshots.find(
        (s) =>
          s.start === start && s.granularity === granularity && s.preset_window_days === preset,
      )!;
      const metrics = row.metrics as {
        totals: Record<string, unknown>;
        series: Record<string, { value: number | null }[]>;
      };
      const stats = async (
        table: 'traffic_page_stats' | 'traffic_query_stats',
        key: 'canonical_url' | 'normalized_query',
      ) =>
        (
          await db
            .selectFrom(table)
            .select([key, 'metrics'])
            .where('snapshot_id', '=', row.id)
            .execute()
        ).map((s) => [
          (s as Record<string, unknown>)[key],
          (s.metrics as { clicks: number }).clicks,
        ]);
      return {
        clicks: metrics.totals.clicks,
        impressions: metrics.totals.impressions,
        position: metrics.totals.position,
        sessions: metrics.totals.sessions,
        series: metrics.series.clicks!.map((p) => p.value),
        pages: await stats('traffic_page_stats', 'canonical_url'),
        queries: await stats('traffic_query_stats', 'normalized_query'),
      };
    };
    const month = { clicks: 19, impressions: 200, position: 4.1, sessions: 11 };
    const stats = { pages: [['https://example.test/guide', 5]], queries: [['best shoes', 3]] };
    const shared = { pages: [], queries: [] };
    expect(await view('2026-07-01', 'day', 28)).toMatchObject({ ...month, ...stats });
    expect(await view('2026-07-01', 'month', 28)).toEqual({ ...month, ...shared, series: [19] });
    expect(await view('2026-07-01', 'week', 28)).toEqual({
      ...month,
      ...shared,
      series: [4, 0, 9, 0, 6],
    });
    expect(await view('2026-07-22', 'day', 7)).toMatchObject({
      clicks: 6,
      sessions: 11,
      pages: [['https://example.test/guide', 2]],
      queries: [['best shoes', 3]],
    });
    expect(
      await db
        .selectFrom('search_console_page_daily')
        .select([sql<string>`reporting_date::text`.as('day'), 'canonical_url', 'clicks'])
        .where('project_id', '=', t.projectId)
        .orderBy('reporting_date')
        .execute(),
    ).toEqual([
      { day: '2026-07-14', canonical_url: 'https://example.test/guide', clicks: 3 },
      { day: '2026-07-28', canonical_url: 'https://example.test/guide', clicks: 2 },
    ]);
  });

  it('commits each window whole, so a cancelled refresh keeps finished windows and the retry completes', async () => {
    const seed = await importSeed(db, t);
    await metric(db, seed, { metrics: { impressions: 50, clicks: 5 } });
    const row = await task(db, t, 'traffic_snapshot_refresh');
    let writes = 0;
    await expect(
      refreshTrafficSnapshot(row, {
        ...context,
        checkCancelled: async (boundary) => {
          if (boundary === 'snapshot write' && ++writes === 2) throw new TaskCancelledError();
        },
      }),
    ).rejects.toBeInstanceOf(TaskCancelledError);
    const windows = async () =>
      (
        await db
          .selectFrom('traffic_snapshots')
          .select([sql<string>`window_start::text`.as('start'), 'granularity'])
          .where('project_id', '=', t.projectId)
          .execute()
      )
        .map((r) => `${r.start}/${r.granularity}`)
        .sort();
    expect(await windows()).toEqual(['2026-07-01/day', '2026-07-01/month', '2026-07-01/week']);
    await refreshTrafficSnapshot(row, context);
    expect(await windows()).toEqual([
      '2026-07-01/day',
      '2026-07-01/month',
      '2026-07-01/week',
      '2026-07-22/day',
      '2026-07-22/month',
      '2026-07-22/week',
      '2026-07-28/day',
      '2026-07-28/month',
      '2026-07-28/week',
    ]);
    const week = await db
      .selectFrom('traffic_snapshots')
      .select('metrics')
      .where('project_id', '=', t.projectId)
      .where('preset_window_days', '=', 7)
      .where('granularity', '=', 'day')
      .executeTakeFirstOrThrow();
    expect((week.metrics as { totals: { clicks: number } }).totals.clicks).toBe(5);
  });

  it('reads Search Console page quality from the day snapshot reaching furthest, not the newest narrow one', async () => {
    const snapshot = async (start: string, end: string, createdAt: string) => {
      const days = Array.from({ length: inclusiveDays(start, end) }, (_, i) => ({
        day: addDays(start, i),
        revision: 1,
        flags: [],
        not_yet_reported: false,
      }));
      await db
        .insertInto('traffic_snapshots')
        .values({
          id: crypto.randomUUID(),
          workspace_id: t.workspaceId,
          project_id: t.projectId,
          window_start: start,
          window_end: end,
          granularity: 'day',
          coverage: JSON.stringify({ analytics_quality: { gsc_page_daily: days } }),
          formula_version: 'test',
          normalization_version: 'test',
          created_at: new Date(createdAt),
        })
        .execute();
    };
    await snapshot('2026-07-01', '2026-07-23', '2026-07-24T00:00:00Z');
    await snapshot('2026-07-15', '2026-07-21', '2026-07-25T00:00:00Z');
    const quality = await persistedSearchPageQuality(db, t, {
      start: '2026-07-20',
      end: '2026-07-25',
    });
    expect(quality.map((q) => [q.day, q.revision, q.not_yet_reported])).toEqual([
      ['2026-07-20', 1, false],
      ['2026-07-21', 1, false],
      ['2026-07-22', 1, false],
      ['2026-07-23', 1, false],
      ['2026-07-24', null, true],
      ['2026-07-25', null, true],
    ]);
  });

  it('retains at most twice the provenance limit of row ids however many rows fold into one key', () => {
    const limit = policy.traffic.TRAFFIC_PROVENANCE_ID_LIMIT;
    const accum = new GscAccum();
    const ids = Array.from({ length: 20 * limit }, (_, i) => `row-${String(i).padStart(6, '0')}`);
    for (const id of [...ids].reverse())
      accum.add({
        id,
        source_artifact_id: 'artifact',
        property_ref: 'p',
        provider: 'gsc',
        dataset: 'gsc_query_daily',
        date: WINDOW[1],
        dimension_key: `shoes | ${WINDOW[1]}`,
        resync_seq: 0,
        metrics: { clicks: 1, impressions: 2 },
      });
    expect(accum.rowIds.held).toBeLessThanOrEqual(2 * limit);
    expect(accum.measures()).toMatchObject({ clicks: 20 * limit, impressions: 40 * limit });
    expect(sourceFields(accum)).toMatchObject({
      source_metric_row_ids: ids.slice(0, limit),
      counts: { source_metric_row_count: 20 * limit },
    });
  });

  it('rewrites a snapshot reading only its own stat rows while the statistics miss rows written in the same transaction', async () => {
    const tables = [
      'traffic_page_stats',
      'traffic_query_stats',
      'performance_dimension_stats',
    ] as const;
    const snapshots = Array.from({ length: 4 }, () => crypto.randomUUID());
    const target = snapshots[3]!;
    const refresh = await task(db, t, 'traffic_snapshot_refresh');
    const empty: Projection = {
      granularity: 'week',
      metrics: { totals: {}, series: {}, provenance: {} },
      pages: [],
      queries: [],
      dimensions: [],
      dimension_counts: {},
      source_metric_row_ids: [],
      source_artifact_ids: [],
    };
    const write = (trx: typeof db, start: string) =>
      persist(trx, {
        task: refresh,
        target: { start, end: addDays(start, 6), grain: 'week', preset: null, verifies: false },
        projection: empty,
        coverage: {},
        preserve: false,
      });
    const outcome = await db.transaction().execute(async (trx) => {
      await trx
        .insertInto('traffic_snapshots')
        .values(
          snapshots.map((id, i) => ({
            id,
            workspace_id: t.workspaceId,
            project_id: t.projectId,
            window_start: addDays('2026-01-05', 7 * i),
            window_end: addDays('2026-01-11', 7 * i),
            granularity: 'week',
            formula_version: 'test',
            normalization_version: 'test',
            created_at: new Date(),
          })),
        )
        .execute();
      const filled = snapshots.flatMap((snapshot) =>
        Array.from({ length: snapshot === target ? 2 : 400 }, (_, i) => ({
          id: crypto.randomUUID(),
          workspace_id: t.workspaceId,
          project_id: t.projectId,
          snapshot_id: snapshot,
          created_at: new Date(),
          key: `key-${i}`,
        })),
      );
      await trx
        .insertInto('traffic_page_stats')
        .values(
          filled.map(({ key, ...row }) => ({
            ...row,
            canonical_url: `https://example.test/${key}`,
          })),
        )
        .execute();
      await trx
        .insertInto('traffic_query_stats')
        .values(filled.map(({ key, ...row }) => ({ ...row, normalized_query: key })))
        .execute();
      await trx
        .insertInto('performance_dimension_stats')
        .values(
          filled.map(({ key, ...row }) => ({
            ...row,
            dimension: 'query',
            dimension_key: key,
            display_value: key,
          })),
        )
        .execute();
      const tuplesRead = async () =>
        Object.fromEntries(
          (
            await sql<{ relname: string; read: string }>`
              select relname, coalesce(seq_tup_read, 0) + coalesce(idx_tup_fetch, 0) as read
              from pg_stat_xact_user_tables where relname = any(${tables}::text[])`.execute(trx)
          ).rows.map((r) => [r.relname, Number(r.read)]),
        );
      const readBy = async (step: () => Promise<unknown>) => {
        const before = await tuplesRead();
        const result = await step();
        const after = await tuplesRead();
        return { result, read: tables.map((table) => after[table]! - before[table]!) };
      };
      const rewritten = await readBy(() => write(trx, addDays('2026-01-05', 21)));
      const created = await readBy(() => write(trx, '2026-03-02'));
      const left = await Promise.all(
        tables.map(
          async (table) =>
            (
              await trx
                .selectFrom(table)
                .select('snapshot_id')
                .where('workspace_id', '=', t.workspaceId)
                .execute()
            ).filter((row) => row.snapshot_id === target).length,
        ),
      );
      return { rewritten, created, left };
    });
    expect(outcome.rewritten.result).toBe(target);
    expect(outcome.left).toEqual([0, 0, 0]);
    for (const read of outcome.rewritten.read) expect(read).toBeLessThan(400);
    expect(outcome.created.read).toEqual([0, 0, 0]);
  });
});
