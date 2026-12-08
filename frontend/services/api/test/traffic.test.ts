import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { policy } from '../src/config.ts';
import { addDays } from '../src/calendar-days.ts';
import { refreshTrafficSnapshot, projectPerformanceRange } from '../src/traffic/snapshot.ts';
import { buildTrafficProjection, TrafficProjectionBuilder } from '../src/traffic/projection.ts';
import { TaskCancelledError } from '../src/queue/executor.ts';
import { ReferralClassifications } from '../src/referrals/persisted.ts';
import { pagesRead } from '../src/ai-traffic/pages.ts';
import { asOwner, Fixtures, testDatabase } from './support.ts';
import {
  importSeed,
  metric,
  requests,
  task,
  tenant,
  WINDOW,
  type Tenant,
} from './traffic-fixtures.ts';

const db = testDatabase(),
  fixtures = new Fixtures(db);
const context = { db, maxAttempts: 3, checkCancelled: async () => {} };
const unclassified = new ReferralClassifications([]);
let t: Tenant, request: ReturnType<typeof requests>;
beforeEach(async () => {
  t = await tenant(db, fixtures);
  request = requests(db, t);
});
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});
async function refreshed() {
  const seed = await importSeed(db, t);
  const id = await metric(db, seed, {});
  await refreshTrafficSnapshot(await task(db, t, 'traffic_snapshot_refresh'), context);
  return { seed, id };
}

describe('traffic projections and Performance', () => {
  it('projects Search Console pages and organic landings per day for Page explorer', async () => {
    const seed = await importSeed(db, t, 'gsc_page_daily');
    const page = (date: string, metrics: Record<string, number>) =>
      metric(db, seed, { date, values: ['https://example.test/guide', date], metrics });
    await page('2026-07-20', { clicks: 3, impressions: 100, position: 2 });
    await page('2026-07-21', { clicks: 1, impressions: 300, position: 6 });
    await metric(db, seed, {
      date: '2026-07-20',
      values: ['https://example.test/reset/abc123', '2026-07-20'],
      metrics: { clicks: 9, impressions: 9, position: 1 },
    });
    const landing = (source: string, medium: string, sessions: number) =>
      metric(db, seed, {
        dataset: 'ga4_landing_daily',
        date: '2026-07-20',
        values: ['/guide', source, medium, 'example.test', '2026-07-20'],
        metrics: { sessions, engagedSessions: 1, keyEvents: 0 },
      });
    await landing('google', 'organic', 7);
    await landing('chatgpt.com', 'referral', 4);
    await refreshTrafficSnapshot(await task(db, t, 'traffic_snapshot_refresh'), context);
    const scope = { workspaceId: t.workspaceId, projectId: t.projectId };
    const read = async (signal?: string) =>
      (
        await pagesRead(db, scope, { start_date: WINDOW[0], end_date: WINDOW[1], signal })
      ).items.map((r) => [
        r.canonical_url,
        r.search_clicks.value,
        r.search_impressions,
        r.search_position,
        r.organic_sessions.value,
      ]);
    expect(await read('search_clicks')).toEqual([['https://example.test/guide', 4, 400, 5, 7]]);
    expect(await read('citations')).toEqual([]);
  });

  it('refreshes every preset/granularity atomically, preserves provenance and enqueues one demand handoff', async () => {
    const { id } = await refreshed();
    const rows = await db
      .selectFrom('traffic_snapshots')
      .selectAll()
      .where('project_id', '=', t.projectId)
      .execute();
    expect(
      rows.every((r) => JSON.stringify(r.source_metric_row_ids) === JSON.stringify([id])),
    ).toBe(true);
    const successors = await db
      .selectFrom('analytics_tasks')
      .select('task_kind')
      .where('project_id', '=', t.projectId)
      .where('task_kind', '!=', 'traffic_snapshot_refresh')
      .execute();
    expect(successors.map((r) => r.task_kind).sort()).toEqual(['demand_snapshot_refresh']);
    const before = rows.map((r) => r.id).sort();
    await refreshTrafficSnapshot(await task(db, t, 'traffic_snapshot_refresh'), context);
    expect(
      (
        await db
          .selectFrom('traffic_snapshots')
          .select('id')
          .where('project_id', '=', t.projectId)
          .execute()
      )
        .map((r) => r.id)
        .sort(),
    ).toEqual(before);
  });

  it('anchors presets and Demand on the latest reported Search Console day, leaving lag unavailable', async () => {
    const seed = await importSeed(db, t);
    await metric(db, seed, { date: '2026-07-20', metrics: { impressions: 50, clicks: 5 } });
    await metric(db, seed, { date: '2026-07-26', metrics: { impressions: 100, clicks: 1 } });
    await refreshTrafficSnapshot(await task(db, t, 'traffic_snapshot_refresh'), context);
    const month = (await request('performance?range=month')).body.selected;
    expect([month.window_start, month.window_end]).toEqual(['2026-06-29', '2026-07-26']);
    const synced = await db
      .selectFrom('traffic_snapshots')
      .select('metrics')
      .where('project_id', '=', t.projectId)
      .where('window_start', '=', sql<Date>`${WINDOW[0]}::date`)
      .where('window_end', '=', sql<Date>`${WINDOW[1]}::date`)
      .where('granularity', '=', 'day')
      .executeTakeFirstOrThrow();
    const clicks = new Map(
      (
        synced.metrics as { series: { clicks: { date: string; value: number | null }[] } }
      ).series.clicks.map((point) => [point.date, point.value]),
    );
    expect(
      ['2026-07-21', '2026-07-26', '2026-07-27', '2026-07-28'].map((d) => clicks.get(d)),
    ).toEqual([0, 1, null, null]);
    await refreshTrafficSnapshot(
      await task(db, t, 'traffic_snapshot_refresh', ['2026-07-25', '2026-07-28']),
      context,
    );
    const demand = await db
      .selectFrom('analytics_tasks')
      .select('payload')
      .where('project_id', '=', t.projectId)
      .where('task_kind', '=', 'demand_snapshot_refresh')
      .execute();
    expect(demand.map((row) => row.payload)).toMatchObject([
      { window_start: '2026-06-29', window_end: '2026-07-26' },
    ]);
  });

  it('keeps lagging Search Console days not yet reported, flags only mapped providers, and nulls zeros per day', async () => {
    const seed = await importSeed(db, t);
    await metric(db, seed, { date: '2026-07-25', metrics: { impressions: 40, clicks: 0 } });
    await metric(db, seed, {
      dataset: 'gsc_query_daily',
      date: '2026-07-25',
      values: ['zero click', '2026-07-25'],
      metrics: { impressions: 40, clicks: 0, position: 3 },
    });
    const window: [string, string] = ['2026-06-28', WINDOW[1]];
    await refreshTrafficSnapshot(await task(db, t, 'traffic_snapshot_refresh', window), context);
    const snapshot = await db
      .selectFrom('traffic_snapshots')
      .select(['id', 'metrics', 'coverage'])
      .where('project_id', '=', t.projectId)
      .where('window_start', '=', sql<Date>`${window[0]}::date`)
      .where('window_end', '=', sql<Date>`${window[1]}::date`)
      .where('granularity', '=', 'day')
      .executeTakeFirstOrThrow();
    const metrics = snapshot.metrics as {
      totals: Record<string, number | null>;
      series: { clicks: { date: string; value: number | null }[] };
    };
    expect(metrics.totals).toMatchObject({ clicks: 0, impressions: 40 });
    const clicks = new Map(metrics.series.clicks.map((point) => [point.date, point.value]));
    expect(
      ['2026-06-29', '2026-07-24', '2026-07-25', '2026-07-26', '2026-07-28'].map((d) =>
        clicks.get(d),
      ),
    ).toEqual([null, 0, 0, null, null]);
    const quality = (
      snapshot.coverage as {
        analytics_quality: Record<
          string,
          { day: string; flags: string[]; not_yet_reported: boolean }[]
        >;
      }
    ).analytics_quality;
    expect(Object.keys(quality).sort()).toEqual([
      'gsc_country_daily',
      'gsc_day_daily',
      'gsc_device_daily',
      'gsc_page_daily',
      'gsc_query_daily',
    ]);
    const days = new Map(quality.gsc_day_daily!.map((q) => [q.day, q]));
    expect(
      ['2026-06-29', '2026-07-25', '2026-07-26'].map((d) => {
        const q = days.get(d);
        return [q?.flags, q?.not_yet_reported];
      }),
    ).toEqual([
      [['unavailable'], false],
      [[], false],
      [[], true],
    ]);
    const table = await request(`performance/table?snapshot_id=${snapshot.id}&dimension=query`);
    expect(table.body.items.map((r) => [r.dimension_key, r.metrics])).toEqual([
      ['zero click', { clicks: 0, impressions: 40, ctr: 0, position: 3 }],
    ]);
  });

  it.each([
    ['2026-07-29T12:00:00Z', null, true],
    ['2026-08-20T12:00:00Z', 0, false],
  ])(
    'a Search Console day silent in a revision fetched at %s reads %s',
    async (fetchedAt, july23, pending) => {
      const seed = await importSeed(db, t);
      await metric(db, seed, { date: '2026-07-20' });
      await metric(db, seed, { date: '2026-07-27', revision: 1 });
      await db
        .updateTable('integration_sync_runs')
        .set({ window_start: '2026-07-26', window_end: WINDOW[1] })
        .where('connection_id', '=', seed.connectionId)
        .where('resync_seq', '=', 1)
        .execute();
      await asOwner((owner) =>
        owner
          .updateTable('integration_import_artifacts')
          .set({ fetched_at: new Date(fetchedAt) })
          .where('id', '=', seed.artifactId)
          .execute(),
      );
      await refreshTrafficSnapshot(await task(db, t, 'traffic_snapshot_refresh'), context);
      const snapshot = await db
        .selectFrom('traffic_snapshots')
        .select(['metrics', 'coverage'])
        .where('project_id', '=', t.projectId)
        .where('window_start', '=', sql<Date>`${WINDOW[0]}::date`)
        .where('window_end', '=', sql<Date>`${WINDOW[1]}::date`)
        .where('granularity', '=', 'day')
        .executeTakeFirstOrThrow();
      const series = (
        snapshot.metrics as {
          series: { clicks: { date: string; value: number | null }[] };
        }
      ).series.clicks;
      const clicks = new Map(series.map((point) => [point.date, point.value]));
      const days = ['2026-07-19', '2026-07-20', '2026-07-23', '2026-07-26', '2026-07-27'];
      expect(days.map((d) => clicks.get(d))).toEqual([0, 1, july23, 0, 1]);
      const quality = (
        snapshot.coverage as {
          analytics_quality: {
            gsc_day_daily: { day: string; not_yet_reported: boolean }[];
          };
        }
      ).analytics_quality.gsc_day_daily;
      const unreported = new Map(quality.map((q) => [q.day, q.not_yet_reported]));
      expect(days.map((d) => unreported.get(d))).toEqual([false, false, pending, false, false]);
    },
  );

  it('counts only imported days as covered, not a gap between two imports', async () => {
    const seed = await importSeed(db, t);
    await metric(db, seed, {});
    await metric(db, seed, { date: '2026-06-10', revision: 1 });
    await db
      .updateTable('integration_sync_runs')
      .set({ window_start: '2026-06-10', window_end: '2026-06-10' })
      .where('connection_id', '=', seed.connectionId)
      .where('resync_seq', '=', 1)
      .execute();
    await refreshTrafficSnapshot(await task(db, t, 'traffic_snapshot_refresh'), context);
    const { body } = await request(`performance?range=custom&from=${WINDOW[0]}&to=${WINDOW[1]}`);
    expect(body.coverage).toMatchObject({
      earliest_date: '2026-06-10',
      latest_date: WINDOW[1],
      covered_days: 29,
    });
  });

  it('observes zeros through a fallback from a newer truncated run', async () => {
    const seed = await importSeed(db, t);
    await metric(db, seed, { metrics: { impressions: 0, clicks: 0 } });
    await metric(db, seed, { revision: 1, metrics: { impressions: 500, clicks: 50 } });
    await asOwner((owner) =>
      owner
        .updateTable('integration_import_artifacts')
        .set({ extract_metadata: JSON.stringify({ truncated: true }) })
        .where('sync_run_id', 'in', (q) =>
          q
            .selectFrom('integration_sync_runs')
            .select('id')
            .where('connection_id', '=', seed.connectionId)
            .where('resync_seq', '=', 1),
        )
        .execute(),
    );
    await refreshTrafficSnapshot(await task(db, t, 'traffic_snapshot_refresh'), context);
    const { body } = await request(`performance?range=custom&from=${WINDOW[0]}&to=${WINDOW[1]}`);
    expect(body.selected.totals).toMatchObject({ clicks: 0, impressions: 0 });
    expect(body.coverage.analytics_quality.gsc_day_daily?.at(-1)).toEqual({
      day: WINDOW[1],
      revision: 0,
      flags: ['partition_fallback'],
    });
  });

  it('marks an earlier display range a later refresh overlaps stale, and projects it again on request', async () => {
    const seed = await importSeed(db, t);
    await metric(db, seed, {});
    const display: [string, string] = ['2026-07-10', WINDOW[1]];
    const first = await task(db, t, 'performance_range_projection', display);
    await projectPerformanceRange(first, context);
    await db
      .updateTable('analytics_tasks')
      .set({ status: 'succeeded' })
      .where('id', '=', first.id)
      .execute();
    const read = async () =>
      (await request(`performance?range=custom&from=${display[0]}&to=${display[1]}`)).body.selected;
    const before = await read();
    expect(before.totals.clicks).toBe(1);
    await metric(db, seed, { revision: 1, metrics: { clicks: 99, impressions: 100 } });
    await refreshTrafficSnapshot(
      await task(db, t, 'traffic_snapshot_refresh', ['2026-07-20', WINDOW[1]]),
      context,
    );
    expect((await read()).snapshot_id).toBeNull();
    const url = `performance/range?from=${display[0]}&to=${display[1]}`;
    const again = (await request(url, { method: 'POST' })).body;
    expect(again).toMatchObject({ status: 'queued' });
    expect(again.task_id).not.toBe(first.id);
    const row = await db
      .selectFrom('analytics_tasks')
      .selectAll()
      .where('id', '=', again.task_id)
      .executeTakeFirstOrThrow();
    await projectPerformanceRange(row, context);
    expect(await read()).toMatchObject({
      snapshot_id: before.snapshot_id,
      totals: { clicks: 99, impressions: 100 },
    });
  });

  it('keeps headers GSC-only, Bing separate, and unavailable different from measured zero', async () => {
    const seed = await importSeed(db, t);
    await metric(db, seed, { metrics: { impressions: 0, clicks: 0 } });
    await metric(db, seed, {
      dataset: 'gsc_query_daily',
      values: ['query', WINDOW[1]],
      metrics: { impressions: 900, clicks: 30 },
    });
    await metric(db, seed, {
      dataset: 'bing_query_daily',
      values: ['query', WINDOW[1]],
      metrics: { impressions: 800, clicks: 20 },
    });
    await refreshTrafficSnapshot(await task(db, t, 'traffic_snapshot_refresh'), context);
    const { body } = await request('performance?range=month');
    expect(body.selected).toMatchObject({
      evidence_state: 'observed_zero',
      totals: { clicks: 0, impressions: 0, sessions: null, ctr: null },
    });
    expect(body.unavailable_dimensions).toContain('search_appearance');
    for (const [dimension, clicks] of [
      ['query', 30],
      ['bing_query', 20],
    ] as const) {
      const page = await request(
        `performance/table?snapshot_id=${body.selected.snapshot_id}&dimension=${dimension}`,
      );
      expect(page.body.items[0]?.metrics.clicks).toBe(clicks);
    }
  });

  it.each(['day', 'week', 'month', '3_months', '6_months', 'last_synced'])(
    'resolves %s dates independently of bucket size',
    async (range) => {
      await refreshed();
      const daily = await request(`performance?range=${range}&granularity=day`);
      const weekly = await request(`performance?range=${range}&granularity=week`);
      expect(daily.response.status).toBe(200);
      expect([weekly.body.selected.window_start, weekly.body.selected.window_end]).toEqual([
        daily.body.selected.window_start,
        daily.body.selected.window_end,
      ]);
      if (range.endsWith('months')) expect(daily.body.selected.snapshot_id).toBeNull();
    },
  );

  it('shows the last refreshed sync window until the next refresh replaces it', async () => {
    const seed = await importSeed(db, t);
    const first = addDays(WINDOW[0], 1);
    await metric(db, seed, { date: first, values: [first] });
    await metric(db, seed, {});
    await refreshTrafficSnapshot(await task(db, t, 'traffic_snapshot_refresh'), context);
    const later = addDays(WINDOW[1], 2);
    const selected = async () => {
      const { body } = await request('performance?range=last_synced');
      return [body.selected.window_end, body.selected.snapshot_id === null];
    };
    expect(await selected()).toEqual([WINDOW[1], false]);
    await metric(db, seed, {
      dataset: 'ga4_channel_daily',
      date: later,
      values: ['Organic Search', later],
      metrics: { sessions: 3, engagedSessions: 1, keyEvents: 0 },
    });
    expect(await selected()).toEqual([WINDOW[1], false]);
    await refreshTrafficSnapshot(
      await task(db, t, 'traffic_snapshot_refresh', [later, later]),
      context,
    );
    expect(await selected()).toEqual([later, false]);
    const generations = await db
      .selectFrom('traffic_snapshots')
      .select(sql<string>`window_end::text`.as('end'))
      .distinct()
      .where('project_id', '=', t.projectId)
      .where('preset_window_days', 'is', null)
      .where('window_start', '=', sql<Date>`${first}::date`)
      .execute();
    expect(generations).toEqual([{ end: later }]);
  });

  it('unprojected reads remain empty and never enqueue; previous/custom comparisons use exact windows', async () => {
    const initial = await request(
      'performance?range=custom&from=2026-07-01&to=2026-07-28&compare=previous',
    );
    expect(initial.body.selected.snapshot_id).toBeNull();
    expect(initial.body.comparison).toMatchObject({
      window_start: '2026-06-03',
      window_end: '2026-06-30',
      snapshot_id: null,
    });
    expect(
      await db
        .selectFrom('analytics_tasks')
        .select('id')
        .where('project_id', '=', t.projectId)
        .execute(),
    ).toEqual([]);
    await refreshed();
    expect(
      (await request('performance?range=month&compare=custom&compare_from=2026-06-01')).response
        .status,
    ).toBe(422);
    expect(
      (await request('performance?range=month&compare=year_over_year')).body.comparison?.window_end,
    ).toBe('2025-07-29');
  });

  it.each([
    'range=bad',
    'compare=bad',
    'granularity=',
    'from=2026-07-01',
    'from=2026-07-30&to=2026-07-01',
  ])('rejects invalid query %s', async (query) => {
    expect((await request(`performance?${query}`)).response.status).toBe(422);
  });

  it('binds cursor to filters, uses persisted counts and retains null comparison for unobserved keys', async () => {
    const seed = await importSeed(db, t);
    for (let i = 0; i < 12; i++)
      await metric(db, seed, {
        dataset: 'gsc_query_daily',
        values: [`query ${i}`, WINDOW[1]],
        metrics: { impressions: 100, clicks: i, position: i % 2 ? null : 5 },
      });
    await refreshTrafficSnapshot(await task(db, t, 'traffic_snapshot_refresh'), context);
    const dashboard = await request('performance?range=custom&from=2026-07-01&to=2026-07-28');
    const id = dashboard.body.selected.snapshot_id;
    const first = await request(`performance/table?snapshot_id=${id}`);
    expect(first.body.total_count).toBe(12);
    expect(first.body.items.map((r) => r.metrics.clicks)).toEqual([11, 10, 9, 8, 7, 6, 5, 4, 3, 2]);
    const second = await request(
      `performance/table?snapshot_id=${id}&cursor=${encodeURIComponent(first.body.next_cursor!)}`,
    );
    expect(second.body.items.map((r) => r.metrics.clicks)).toEqual([1, 0]);
    expect(second.body.next_cursor).toBeNull();
    for (const changed of ['page_size=25', 'sort=clicks', 'dimension=page'])
      expect(
        (
          await request(
            `performance/table?snapshot_id=${id}&${changed}&cursor=${encodeURIComponent(first.body.next_cursor!)}`,
          )
        ).response.status,
      ).toBe(400);
    for (const invalid of ['page_size=12', 'sort=bogus', 'dimension=bogus'])
      expect(
        (await request(`performance/table?snapshot_id=${id}&${invalid}`)).response.status,
      ).toBe(422);
    expect(first.body.items[0]?.comparison_metrics).toBeNull();
    const weekly = await request(
      'performance?range=custom&from=2026-07-01&to=2026-07-28&granularity=week',
    );
    expect(weekly.body.selected.snapshot_id).not.toBe(id);
    const fromWeek = await request(
      `performance/table?snapshot_id=${weekly.body.selected.snapshot_id}&compare_snapshot_id=${id}`,
    );
    expect([fromWeek.body.total_count, fromWeek.body.items.map((r) => r.metrics.clicks)]).toEqual([
      12,
      [11, 10, 9, 8, 7, 6, 5, 4, 3, 2],
    ]);
    expect(fromWeek.body.items[0]?.comparison_metrics?.clicks).toBe(11);
  });

  it('range requests dedupe, project all missing grains and preserve existing rows without downstream effects', async () => {
    const seed = await importSeed(db, t);
    await metric(db, seed, {});
    const url = 'performance/range?from=2026-07-01&to=2026-07-28';
    const one = await request(url, { method: 'POST' }),
      two = await request(url, { method: 'POST' });
    expect(one.response.status).toBe(202);
    expect(two.body.task_id).toBe(one.body.task_id);
    const row = await db
      .selectFrom('analytics_tasks')
      .selectAll()
      .where('id', '=', one.body.task_id)
      .executeTakeFirstOrThrow();
    await projectPerformanceRange(row, context);
    const before = await db
      .selectFrom('traffic_snapshots')
      .selectAll()
      .where('project_id', '=', t.projectId)
      .orderBy('id')
      .execute();
    await metric(db, seed, { revision: 1, metrics: { clicks: 99, impressions: 100 } });
    await projectPerformanceRange(row, context);
    expect(
      await db
        .selectFrom('traffic_snapshots')
        .selectAll()
        .where('project_id', '=', t.projectId)
        .orderBy('id')
        .execute(),
    ).toEqual(before);
    expect(before).toHaveLength(3);
    expect(
      await db
        .selectFrom('analytics_tasks')
        .select('id')
        .where('project_id', '=', t.projectId)
        .execute(),
    ).toHaveLength(1);
    expect((await request(`performance/range/${row.id}`)).body.task_id).toBe(row.id);
    expect(
      (await request('performance/range?from=2020-01-01&to=2026-01-01', { method: 'POST' }))
        .response.status,
    ).toBe(422);
  });

  it('clamps a custom range to the latest projected date and admits a retry after failure', async () => {
    const seed = await importSeed(db, t);
    await metric(db, seed, {});
    await refreshTrafficSnapshot(await task(db, t, 'traffic_snapshot_refresh'), context);
    await metric(db, seed, { date: '2026-08-10' });
    const url = 'performance/range?from=2026-07-01&to=2026-08-15';
    const first = await request(url, { method: 'POST' });
    expect([first.body.window_start, first.body.window_end]).toEqual(['2026-07-01', WINDOW[1]]);
    expect(
      (await request('performance/range?from=2026-07-29&to=2026-08-15', { method: 'POST' }))
        .response.status,
    ).toBe(422);
    await db
      .updateTable('analytics_tasks')
      .set({ status: 'failed' })
      .where('id', '=', first.body.task_id)
      .execute();
    const retried = await request(url, { method: 'POST' });
    expect(retried.body).toMatchObject({ status: 'queued', window_end: WINDOW[1] });
    expect(retried.body.task_id).not.toBe(first.body.task_id);
    expect((await request(url, { method: 'POST' })).body.task_id).toBe(retried.body.task_id);
    const row = await db
      .selectFrom('analytics_tasks')
      .selectAll()
      .where('id', '=', retried.body.task_id)
      .executeTakeFirstOrThrow();
    await projectPerformanceRange(row, context);
    const read = (await request('performance?range=custom&from=2026-07-01&to=2026-08-15')).body;
    expect(read.selected.window_end).toBe(WINDOW[1]);
    expect(read.selected.snapshot_id).not.toBeNull();
  });

  it('anchors extended ranges on the refresh anchor, not a later display-only range', async () => {
    await refreshed();
    await projectPerformanceRange(
      await task(db, t, 'performance_range_projection', ['2026-07-01', '2026-08-15']),
      context,
    );
    const body = (await request('performance?range=3_months')).body;
    expect([body.selected.window_start, body.selected.window_end]).toEqual([
      '2026-04-30',
      WINDOW[1],
    ]);
  });

  it('queues a custom range for the runner instead of projecting it in the request', async () => {
    const seed = await importSeed(db, t);
    await metric(db, seed, {});
    await refreshTrafficSnapshot(await task(db, t, 'traffic_snapshot_refresh'), context);
    const admitted = await request('performance/range?from=2026-07-02&to=2026-07-28', {
      method: 'POST',
    });
    expect(admitted.body.status).toBe('queued');
    expect(
      (await request(`performance/range/${admitted.body.task_id}/run`, { method: 'POST' })).response
        .status,
    ).toBe(404);
    const row = await db
      .selectFrom('analytics_tasks')
      .selectAll()
      .where('id', '=', admitted.body.task_id)
      .executeTakeFirstOrThrow();
    expect([row.status, row.attempt_count]).toEqual(['queued', 0]);
    const read = () => request('performance?range=custom&from=2026-07-02&to=2026-07-28');
    expect((await read()).body.selected.snapshot_id).toBeNull();
    await projectPerformanceRange(row, context);
    expect((await read()).body.selected.totals.clicks).toBe(1);
  });

  it('rejects foreign workspace/project/task IDs and viewer writes', async () => {
    await refreshed();
    const other = await tenant(db, fixtures);
    expect((await request('performance', { authenticated: false })).response.status).toBe(404);
    expect((await request('performance', { workspace: other.workspaceId })).response.status).toBe(
      404,
    );
    expect((await request('performance', { project: other.projectId })).response.status).toBe(404);
    const foreign = await task(db, other, 'performance_range_projection');
    expect((await request(`performance/range/${foreign.id}`)).response.status).toBe(404);
    const viewer = await fixtures.user();
    await fixtures.member(t.workspaceId, viewer, 'viewer');
    expect(
      (
        await request('performance/range?from=2026-07-01&to=2026-07-28', {
          method: 'POST',
          user: viewer,
        })
      ).response.status,
    ).toBe(403);
    await expect(
      refreshTrafficSnapshot({ ...foreign, workspace_id: t.workspaceId }, context),
    ).rejects.toThrow();
    expect(
      await db
        .selectFrom('traffic_snapshots')
        .select('id')
        .where('project_id', '=', other.projectId)
        .execute(),
    ).toEqual([]);
    expect((await request(`performance/table?snapshot_id=${randomUUID()}`)).body.items).toEqual([]);
  });

  it('streams selected partition rows across SQL batch boundaries and cancels without publishing partial projections', async () => {
    const seed = await importSeed(db, t, 'gsc_page_daily');
    await metric(db, seed, {
      dataset: 'gsc_day_daily',
      metrics: { impressions: 1000, clicks: policy.traffic.TRAFFIC_METRIC_ROW_BATCH_SIZE },
    });
    const values = Array.from(
      { length: policy.traffic.TRAFFIC_METRIC_ROW_BATCH_SIZE + 1 },
      (_, i) => ({
        id: randomUUID(),
        workspace_id: t.workspaceId,
        project_id: t.projectId,
        property_ref: 'properties/123456789',
        provider: 'gsc',
        dataset: seed.dataset,
        date: WINDOW[1],
        dimension_key: `https://example.test/page-${i} | ${WINDOW[1]}`,
        metrics: JSON.stringify({ impressions: 100, clicks: i }),
        source_artifact_id: seed.artifactId,
        resync_seq: 0,
        importer_version: 'test',
        created_at: new Date(),
      }),
    );
    await db.insertInto('integration_metric_rows').values(values).execute();
    const row = await task(db, t, 'traffic_snapshot_refresh');
    let boundaries = 0;
    await expect(
      refreshTrafficSnapshot(row, {
        ...context,
        checkCancelled: async () => {
          if (++boundaries === 2) throw new TaskCancelledError();
        },
      }),
    ).rejects.toBeInstanceOf(TaskCancelledError);
    expect(
      await db
        .selectFrom('traffic_snapshots')
        .select('id')
        .where('project_id', '=', t.projectId)
        .execute(),
    ).toEqual([]);
    await refreshTrafficSnapshot(row, context);
    expect((await request('performance?range=month')).body.selected.totals.clicks).toBe(
      policy.traffic.TRAFFIC_METRIC_ROW_BATCH_SIZE,
    );
  });

  it('samples provenance separately by source and keeps exact stat counts above the limit', () => {
    const limit = policy.traffic.TRAFFIC_PROVENANCE_ID_LIMIT;
    const rows = Array.from({ length: limit + 1 }, (_, i) => ({
      id: `gsc-${String(i).padStart(5, '0')}`,
      source_artifact_id: 'gsc-artifact',
      property_ref: String(i),
      provider: 'gsc',
      dataset: 'gsc_day_daily',
      date: WINDOW[1],
      dimension_key: WINDOW[1],
      resync_seq: 0,
      metrics: { clicks: 1, impressions: 10 },
    }));
    const ga4 = rows.map((r) => ({
      ...r,
      id: r.id.replace('gsc', 'ga4'),
      dataset: 'ga4_channel_daily',
      dimension_key: 'Organic Search | 20260728',
      metrics: { sessions: 2 },
    }));
    const projection = buildTrafficProjection({
      windowStart: WINDOW[0],
      windowEnd: WINDOW[1],
      granularity: 'day',
      referrals: unclassified,
      rows: [...rows, ...ga4],
    });
    expect(projection.metrics.totals).toMatchObject({
      clicks: limit + 1,
      sessions: 2 * (limit + 1),
    });
    expect(projection.metrics.provenance).toMatchObject({
      metric_row_total: 2 * (limit + 1),
      metric_rows_sampled: true,
      sampled_stat_rows: 1,
    });
    expect(projection.dimensions[0]?.metrics.source_metric_row_count).toBe(limit + 1);
    expect(projection.source_metric_row_ids).toEqual(ga4.slice(0, limit).map((r) => r.id));
  });

  it('does not turn an empty provider page into the project root', () => {
    const projection = buildTrafficProjection({
      windowStart: WINDOW[0],
      windowEnd: WINDOW[1],
      granularity: 'day',
      referrals: unclassified,
      projectOrigin: 'https://example.test',
      rows: [
        {
          id: 'row',
          source_artifact_id: 'artifact',
          property_ref: 'p',
          provider: 'gsc',
          dataset: 'gsc_page_daily',
          date: WINDOW[1],
          dimension_key: ` | ${WINDOW[1]}`,
          resync_seq: 0,
          metrics: { clicks: 3, impressions: 100 },
        },
      ],
    });
    expect(projection.pages).toEqual([]);
    expect(projection.dimension_counts.page).toBe(0);
    expect(projection.metrics.totals.clicks).toBeNull();
  });

  it('rejects non-finite and boolean provider numbers instead of coercing them', () => {
    const row = {
      id: 'row',
      source_artifact_id: 'artifact',
      property_ref: 'p',
      provider: 'gsc',
      dataset: 'gsc_day_daily',
      date: WINDOW[1],
      dimension_key: WINDOW[1],
      resync_seq: 0,
      metrics: { clicks: true, impressions: Number.NaN, position: Infinity },
    };
    const options = {
      windowStart: WINDOW[0],
      windowEnd: WINDOW[1],
      granularity: 'day',
      referrals: unclassified,
    };
    expect(buildTrafficProjection({ ...options, rows: [row] }).metrics.totals).toMatchObject({
      clicks: 0,
      impressions: 0,
      position: null,
    });
    const builder = new TrafficProjectionBuilder({ ...options, granularities: ['day'] });
    builder.addBatch([row]);
    expect(builder.build('day')).toEqual(buildTrafficProjection({ ...options, rows: [row] }));
  });
});
