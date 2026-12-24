import { sql } from 'kysely';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { policy } from '../src/config.ts';
import { GscAccum, sampledRowIds, sourceCounts } from '../src/traffic/accumulators.ts';
import { createDatabase } from '../src/db/database.ts';
import { PageDays, projectPageDays } from '../src/traffic/page-days.ts';
import { refreshTrafficSnapshot } from '../src/traffic/snapshot.ts';
import { TaskCancelledError } from '../src/queue/executor.ts';
import { persistedSearchPageQuality } from '../src/traffic/search-quality.ts';
import { getPerformanceTable } from '../src/traffic/performance.ts';
import { addDays, inclusiveDays } from '../src/calendar-days.ts';
import { Fixtures, testConfig, testDatabase } from './support.ts';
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

  it('rewrites only the page days whose rows, page identity or formula changed', async () => {
    const seed = await importSeed(db, t);
    const landing = await importSeed(db, t, 'ga4_landing_daily');
    const days = ['2026-07-25', '2026-07-26', '2026-07-27'];
    for (const date of days) {
      await metric(db, seed, {
        dataset: 'gsc_page_daily',
        date,
        values: ['https://example.test/guide', date],
        metrics: { clicks: 3, impressions: 7, position: 1.1 },
      });
      await metric(db, landing, {
        dataset: 'ga4_landing_daily',
        date,
        values: ['/guide', 'google', 'organic', 'example.test', date],
        metrics: { sessions: 5, keyEvents: 0.3 },
      });
    }
    const refresh = async () =>
      refreshTrafficSnapshot(await task(db, t, 'traffic_snapshot_refresh'), context);
    const stored = async (table: 'search_console_page_daily' | 'organic_landing_daily') =>
      new Map(
        (
          await db
            .selectFrom(table)
            .select([sql<string>`reporting_date::text`.as('day'), 'id'])
            .where('project_id', '=', t.projectId)
            .execute()
        ).map((row) => [row.day, row.id]),
      );
    const rewritten = async (change: () => Promise<unknown>) => {
      const before = [
        await stored('search_console_page_daily'),
        await stored('organic_landing_daily'),
      ];
      await change();
      await refresh();
      const after = [
        await stored('search_console_page_daily'),
        await stored('organic_landing_daily'),
      ];
      expect(after.map((table) => [...table.keys()].sort())).toEqual([days, days]);
      return days.filter((day) =>
        after.some((table, index) => table.get(day) !== before[index]?.get(day)),
      );
    };
    await refresh();
    expect(await rewritten(async () => undefined)).toEqual([]);
    expect(
      await rewritten(() =>
        metric(db, seed, {
          dataset: 'gsc_page_daily',
          date: '2026-07-26',
          values: ['https://EXAMPLE.test/guide', '2026-07-26'],
          metrics: { clicks: 1, impressions: 2, position: 4 },
        }),
      ),
    ).toEqual(['2026-07-26']);
    expect(
      await rewritten(() =>
        db
          .updateTable('organic_landing_daily')
          .set({ formula_version: 'earlier' })
          .where('project_id', '=', t.projectId)
          .where('reporting_date', '=', sql<Date>`'2026-07-25'::date`)
          .execute(),
      ),
    ).toEqual(['2026-07-25']);
  });

  it('waits past the lock limit for another refresh and keeps the page day it wrote', async () => {
    const seed = await importSeed(db, t);
    await metric(db, seed, {
      dataset: 'gsc_page_daily',
      values: ['https://example.test/guide', WINDOW[1]],
      metrics: { clicks: 3, impressions: 7, position: 1.1 },
    });
    const project = (database: typeof db) =>
      projectPageDays(
        database,
        {
          workspaceId: t.workspaceId,
          projectId: t.projectId,
          start: WINDOW[0],
          end: WINDOW[1],
        },
        {
          days: new PageDays('https://example.test', new Set(['example.test'])),
          checkCancelled: context.checkCancelled,
        },
      );
    const stored = (database: typeof db) =>
      database
        .selectFrom('search_console_page_daily')
        .select(['id', 'canonical_url', 'clicks'])
        .where('project_id', '=', t.projectId)
        .execute();
    const impatient = createDatabase(testConfig({ DB_LOCK_TIMEOUT_MS: '200' }));
    try {
      const { waiting, written } = await db.transaction().execute(async (first) => {
        const { rows } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(first);
        await project(first);
        const outcome = project(impatient).then(
          () => 'done',
          (error: unknown) => String(error),
        );
        const waits = new Set<string>();
        await expect
          .poll(async () => {
            const blocked = await sql<{ started: string }>`
              select query_start::text as started from pg_stat_activity
              where ${rows[0]!.pid} = any(pg_blocking_pids(pid))`.execute(db);
            for (const row of blocked.rows) waits.add(row.started);
            return waits.size;
          })
          .toBeGreaterThan(1);
        return { waiting: outcome, written: await stored(first) };
      });
      expect(await waiting).toBe('done');
      expect(written).toMatchObject([{ canonical_url: 'https://example.test/guide', clicks: 3 }]);
      expect(await stored(db)).toEqual(written);
    } finally {
      await impatient.destroy();
    }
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
    expect(sampledRowIds([accum])).toEqual(ids.slice(0, limit));
    expect(sourceCounts([accum])).toEqual({ source_metric_row_count: 20 * limit });
  });
});
