import { afterAll, afterEach, beforeEach, expect, it } from 'vitest';
import { policy } from '../src/config.ts';
import { ReferralClassifications } from '../src/referrals/persisted.ts';
import { TrafficProjectionBuilder } from '../src/traffic/projection.ts';
import { addDays } from '../src/calendar-days.ts';
import { projectPerformanceRange, refreshTrafficSnapshot } from '../src/traffic/snapshot.ts';
import { seedProject } from './referral-fixtures.ts';
import { Fixtures, testDatabase } from './support.ts';
import { importSeed, metric, requests, task, tenant, type Tenant } from './traffic-fixtures.ts';

const db = testDatabase(),
  fixtures = new Fixtures(db),
  context = { db, maxAttempts: 3, checkCancelled: async () => {} },
  limits = { ...policy.traffic };
let t: Tenant;
beforeEach(async () => {
  t = await tenant(db, fixtures);
});
afterEach(() => {
  Object.assign(policy.traffic, limits);
});
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

const build = (from: string, project = t.projectId) =>
  requests(db, t)(`performance/range?from=${from}&to=2026-07-28`, { method: 'POST', project });
const queued = async () =>
  (
    await db
      .selectFrom('analytics_tasks')
      .select('id')
      .where('workspace_id', '=', t.workspaceId)
      .execute()
  ).length;

it('limits the ranges being built per project and workspace, and admits more as they finish', async () => {
  policy.traffic.PERFORMANCE_RANGE_ACTIVE_PER_PROJECT = 1;
  policy.traffic.PERFORMANCE_RANGE_ACTIVE_PER_WORKSPACE = 2;
  const [second, third] = [
    await seedProject(db, t.workspaceId),
    await seedProject(db, t.workspaceId),
  ];
  const first = await build('2026-07-01');
  expect(first.response.status).toBe(202);
  expect((await build('2026-07-01')).body.task_id).toBe(first.body.task_id);
  const refused = await build('2026-07-02');
  expect([refused.response.status, refused.response.headers.get('retry-after')]).toEqual([
    429,
    '60',
  ]);
  expect((await build('2026-07-01', second)).response.status).toBe(202);
  expect((await build('2026-07-01', third)).response.status).toBe(429);
  expect(await queued()).toBe(2);
  await db
    .updateTable('analytics_tasks')
    .set({ status: 'succeeded' })
    .where('id', '=', first.body.task_id)
    .execute();
  expect((await build('2026-07-02')).response.status).toBe(202);
});

it('fails a window too large to hold, still projects the others and keeps the last complete one', async () => {
  const seed = await importSeed(db, t, 'gsc_page_daily');
  const page = (path: string, date: string) =>
    metric(db, seed, { date, values: [`https://example.test/${path}`, date] });
  await metric(db, seed, { dataset: 'gsc_day_daily', date: '2026-05-01' });
  await metric(db, seed, { dataset: 'gsc_day_daily', date: '2026-07-27' });
  await page('first', '2026-07-27');
  const refresh = async () =>
    refreshTrafficSnapshot(await task(db, t, 'traffic_snapshot_refresh'), context);
  const windows = async () =>
    (
      await db
        .selectFrom('traffic_snapshots')
        .select(['window_start', 'window_end', 'preset_window_days'])
        .where('project_id', '=', t.projectId)
        .where('granularity', '=', 'day')
        .execute()
    ).map((row) => [row.window_start, row.window_end].map((day) => day.toISOString().slice(0, 10)));
  await refresh();
  expect(await windows()).toContainEqual(['2026-05-01', '2026-07-27']);
  await metric(db, seed, { dataset: 'gsc_day_daily', date: '2026-07-28' });
  for (let i = 0; i < 6; i++) await page(`old-${i}`, '2026-05-02');
  const lastSynced = async () => (await requests(db, t)('performance?range=last_synced')).body;
  expect((await lastSynced()).coverage.oversized_window).toBeNull();
  policy.traffic.TRAFFIC_PROJECTION_MAX_BYTES = 6000;
  await expect(refresh()).rejects.toMatchObject({ code: 'performance_window_too_large' });
  expect(await lastSynced()).toMatchObject({
    selected: { window_start: '2026-05-01', window_end: '2026-07-27' },
    coverage: { oversized_window: { start: '2026-05-01', end: '2026-07-28' } },
  });
  const after = await windows();
  expect(after).toContainEqual(['2026-05-01', '2026-07-27']);
  expect(after).toContainEqual(['2026-07-28', '2026-07-28']);
  expect(after).not.toContainEqual(['2026-05-01', '2026-07-28']);
  await expect(
    projectPerformanceRange(
      await task(db, t, 'performance_range_projection', ['2026-05-01', '2026-07-26']),
      context,
    ),
  ).rejects.toMatchObject({ code: 'performance_window_too_large' });
  policy.traffic.TRAFFIC_PROJECTION_MAX_BYTES = limits.TRAFFIC_PROJECTION_MAX_BYTES;
  await refresh();
  expect(await lastSynced()).toMatchObject({
    selected: { window_end: '2026-07-28' },
    coverage: { oversized_window: null },
  });
});

it('skips a window whose very last row crosses the limit and still projects the others', async () => {
  const seed = await importSeed(db, t, 'gsc_query_daily');
  await metric(db, seed, { dataset: 'gsc_day_daily', date: '2026-05-01' });
  await metric(db, seed, { dataset: 'gsc_day_daily' });
  for (const [query, date] of [
    ['old', '2026-05-02'],
    ['new', '2026-07-28'],
  ])
    await metric(db, seed, { date, values: [query!, date!] });
  policy.traffic.TRAFFIC_PROJECTION_MAX_BYTES = 3500;
  await expect(
    refreshTrafficSnapshot(await task(db, t, 'traffic_snapshot_refresh'), context),
  ).rejects.toMatchObject({ code: 'performance_window_too_large' });
  const built = await db
    .selectFrom('traffic_snapshots')
    .select('preset_window_days')
    .where('project_id', '=', t.projectId)
    .where('granularity', '=', 'day')
    .where('preset_window_days', 'is not', null)
    .execute();
  expect(built).toHaveLength(policy.traffic.PERFORMANCE_SNAPSHOT_WINDOW_DAYS.length);
});

it('returns a range that is too large, without another build, until new data arrives', async () => {
  const seed = await importSeed(db, t, 'gsc_page_daily');
  await metric(db, seed, {});
  const queuedRange = await build('2026-07-01');
  expect(queuedRange.body.failure_reason).toBeNull();
  await db
    .updateTable('analytics_tasks')
    .set({ status: 'failed', error_code: 'performance_window_too_large' })
    .where('id', '=', queuedRange.body.task_id)
    .execute();
  const failed = await requests(db, t)(`performance/range/${queuedRange.body.task_id}`);
  expect(failed.body).toMatchObject({ status: 'failed', failure_reason: 'too_large' });
  expect((await build('2026-07-01')).body).toEqual(failed.body);
  expect(await queued()).toBe(1);
  await metric(db, seed, { revision: 1 });
  const rebuilt = await build('2026-07-01');
  expect(rebuilt.body).toMatchObject({ status: 'queued', failure_reason: null });
  expect(rebuilt.body.task_id).not.toBe(failed.body.task_id);
  expect(await queued()).toBe(2);
});

function dailyQueries(options: { days: number; statRowIds: boolean; names: readonly string[] }) {
  const { days, statRowIds, names } = options;
  const start = '2025-01-01';
  const builder = new TrafficProjectionBuilder({
    windowStart: start,
    windowEnd: addDays(start, days - 1),
    granularities: ['day'],
    referrals: new ReferralClassifications([]),
    statRowIds,
  });
  for (let day = 0; day < days; day++)
    for (const query of names) {
      const date = addDays(start, day);
      builder.addBatch(
        [
          {
            id: `${query}-${day}`,
            property_ref: 'p',
            provider: 'gsc',
            dataset: 'gsc_query_daily',
            date,
            dimension_key: `${query}${policy.traffic.dimension_key_separator}${date}`,
            metrics: { clicks: 1, impressions: 2 },
            source_artifact_id: `artifact-${String(days - day).padStart(4, '0')}`,
            resync_seq: 0,
          },
        ],
        true,
      );
    }
  return builder.build('day').queries;
}

it('holds a key seen on every day of the longest window at close to the cost of one day', () => {
  const days = policy.traffic.TRAFFIC_MAX_WINDOW_DAYS;
  policy.traffic.TRAFFIC_PROJECTION_MAX_BYTES = 6 * 1200;
  policy.traffic.TRAFFIC_PROVENANCE_ID_LIMIT = 3;
  const [first, ...others] = dailyQueries({ days, statRowIds: false, names: ['a', 'b', 'c'] });
  expect(others).toHaveLength(2);
  expect(first).toMatchObject({
    normalized_query: 'a',
    metrics: { clicks: days, source_artifact_count: days },
    source_artifact_ids: ['artifact-0001', 'artifact-0002', 'artifact-0003'],
  });
});

it('counts the row ids a Demand window keeps, so it holds about 56,000 keys seen daily', () => {
  const window = { days: policy.demand.DEMAND_WINDOW_DAYS, statRowIds: true, names: ['a', 'b'] };
  const limit = policy.traffic.TRAFFIC_PROJECTION_MAX_BYTES;
  policy.traffic.TRAFFIC_PROJECTION_MAX_BYTES = (2 * limit) / 56_000;
  expect(dailyQueries(window)).toHaveLength(2);
  policy.traffic.TRAFFIC_PROJECTION_MAX_BYTES = (2 * limit) / 58_000;
  expect(() => dailyQueries(window)).toThrow('Too many distinct pages and queries');
});
