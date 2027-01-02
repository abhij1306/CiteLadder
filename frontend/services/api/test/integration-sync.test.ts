import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  integrationSyncEnqueueSchema,
  integrationSyncRunSchema,
  integrationBackfillProgressSchema,
} from '@citeladder/contracts/integrations';
import { createApp } from '../src/app.ts';
import { integrationSettings } from '../src/integrations/config.ts';
import { enqueueHistoryBackfill } from '../src/integrations/history-backfill.ts';
import { enqueueSyncRun } from '../src/integrations/sync.ts';
import { enqueueTask } from '../src/queue/enqueue.ts';
import { addDays } from '../src/calendar-days.ts';
import { markProjectDeleted } from '../src/projects/service.ts';
import { seedIntegrationTarget } from './integration-fixtures.ts';
import {
  TEST_SESSION_COOKIE,
  Fixtures,
  sessionToken,
  testConfig,
  testDatabase,
  holdClock,
} from './support.ts';

const config = testConfig();
const db = testDatabase(config);
const app = createApp(config, db);
const fixtures = new Fixtures(db);
const settings = integrationSettings({});
let ownerId: string;
const originalTimezone = process.env.TZ;
beforeAll(async () => {
  process.env.TZ = 'Asia/Kolkata';
  ownerId = await fixtures.user();
});
afterEach(() => {
  vi.useRealTimers();
  process.env.TZ = 'Asia/Kolkata';
});
function pinNextUtcHour(hour: number) {
  const at = new Date();
  at.setUTCHours(24 + hour, 0, 0, 0);
  vi.useFakeTimers({ toFake: ['Date'], now: at });
  const today = at.toISOString().slice(0, 10);
  return (offset: number) => addDays(today, offset);
}
afterAll(async () => {
  if (originalTimezone === undefined) delete process.env.TZ;
  else process.env.TZ = originalTimezone;
  await fixtures.cleanup();
  await db.destroy();
});

const daysAgo = (days: number) => addDays(new Date().toISOString().slice(0, 10), -days);

function seedTarget(provider: 'gsc' | 'ga4' | 'bing' = 'gsc') {
  return seedIntegrationTarget({ db, fixtures, ownerId, provider });
}

type Target = Awaited<ReturnType<typeof seedTarget>>;

async function request(
  target: Target,
  suffix: string,
  body?: Record<string, string | undefined>,
  userId: string | null = ownerId,
  method = 'GET',
) {
  const headers: Record<string, string> = { 'x-workspace-id': target.workspaceId };
  if (userId)
    headers.cookie = `${TEST_SESSION_COOKIE}=${await sessionToken({ sub: userId, ver: 0 })}`;
  if (body) headers['content-type'] = 'application/json';
  return app.request(`/api/v1/integrations/${target.connectionId}${suffix}`, {
    method,
    headers,
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

async function enqueue(target: Target, body?: Record<string, string | undefined>) {
  const response = await request(target, '/sync', body, ownerId, 'POST');
  expect(response.status).toBe(202);
  return integrationSyncEnqueueSchema.parse(await response.json());
}

async function detail(target: Target, id: string) {
  const response = await request(target, `/syncs/${id}`);
  expect(response.status).toBe(200);
  return integrationSyncRunSchema.parse(await response.json());
}

async function seedHistory(target: Target, statuses: string[]) {
  const ranges = [
    ['2026-07-04', '2026-07-31'],
    ['2026-06-06', '2026-07-03'],
    ['2026-05-09', '2026-06-05'],
  ];
  for (const [index, status] of statuses.entries()) {
    const [windowStart, windowEnd] = ranges[index]!;
    const run = await enqueueSyncRun(db, {
      ...target,
      windowStart,
      windowEnd,
      syncKind: 'backfill',
    });
    await db
      .updateTable('integration_sync_runs')
      .set({ status })
      .where('id', '=', run.sync_run_id)
      .execute();
  }
}

async function progress(target: Target) {
  const response = await request(target, '/syncs/progress');
  expect(response.status).toBe(200);
  return integrationBackfillProgressSchema.parse(await response.json());
}

describe('integration sync API and immutable windows', () => {
  it('enqueues a sync while a running import holds key-share locks on its workspace and connection', async () => {
    const target = await seedTarget();
    const run = await db.transaction().execute(async (trx) => {
      await trx
        .selectFrom('workspaces')
        .select('id')
        .where('id', '=', target.workspaceId)
        .forKeyShare()
        .execute();
      await trx
        .selectFrom('integration_connections')
        .select('id')
        .where('id', '=', target.connectionId)
        .forKeyShare()
        .execute();
      return enqueueSyncRun(db, { ...target, syncKind: 'on_demand' });
    });
    expect(
      await db
        .selectFrom('integration_sync_runs')
        .select('status')
        .where('id', '=', run.sync_run_id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: 'queued' });
  });

  it('bounds distinct windows concurrently per workspace and leaves duplicates uncharged', async () => {
    holdClock();
    const target = await seedTarget();
    const results = await Promise.all(
      Array.from({ length: settings.sync_on_demand_request_limit + 2 }, (_, index) => {
        const date = daysAgo(index + 3);
        return request(target, '/sync', { window_start: date, window_end: date }, ownerId, 'POST');
      }),
    );
    expect(results.filter((result) => result.status === 202)).toHaveLength(
      settings.sync_on_demand_request_limit,
    );
    expect(results.filter((result) => result.status === 429)).toHaveLength(2);
    const run = await db
      .selectFrom('integration_sync_runs')
      .select(sql<string>`window_start::text`.as('date'))
      .where('workspace_id', '=', target.workspaceId)
      .executeTakeFirstOrThrow();
    const date = run.date;
    expect(
      (await request(target, '/sync', { window_start: date, window_end: date }, ownerId, 'POST'))
        .status,
    ).toBe(409);
    expect(
      await db
        .selectFrom('usage_windows')
        .select('count')
        .where('operation', '=', 'integrations.sync.on_demand')
        .where(
          'subject_hash',
          '=',
          (await import('node:crypto'))
            .createHash('sha256')
            .update(target.workspaceId)
            .digest('hex'),
        )
        .executeTakeFirstOrThrow(),
    ).toEqual({ count: settings.sync_on_demand_request_limit });
    expect((await enqueue(await seedTarget())).status).toBe('queued');
  });

  it('rejects a new window at capacity, frees terminal slots, and exempts scheduled/backfill work', async () => {
    const target = await seedTarget();
    for (let index = 0; index < settings.sync_on_demand_active_limit; index++) {
      const date = `2026-06-${String(index + 1).padStart(2, '0')}`;
      const run = await enqueueSyncRun(db, {
        ...target,
        windowStart: date,
        windowEnd: date,
        syncKind: 'backfill',
      });
      await db
        .updateTable('integration_sync_runs')
        .set({ status: ['queued', 'leased', 'running', 'retry_wait'][index % 4]! })
        .where('id', '=', run.sync_run_id)
        .execute();
    }
    expect(
      (
        await request(
          target,
          '/sync',
          { window_start: daysAgo(5), window_end: daysAgo(5) },
          ownerId,
          'POST',
        )
      ).status,
    ).toBe(429);
    await enqueueSyncRun(db, { ...target, syncKind: 'scheduled' });
    await db
      .updateTable('integration_sync_runs')
      .set({ status: 'succeeded', completed_at: new Date() })
      .where('workspace_id', '=', target.workspaceId)
      .where('window_start', '<=', new Date('2026-06-02T00:00:00Z'))
      .execute();
    expect(
      (await enqueue(target, { window_start: daysAgo(5), window_end: daysAgo(5) })).status,
    ).toBe('queued');
    expect((await enqueue(await seedTarget())).status).toBe('queued');
  });
  it('returns a 202 enqueue identity and freezes the default Pacific-day window without credentials', async () => {
    const target = await seedTarget();
    const day = pinNextUtcHour(3);
    const before = day(-2);
    const enqueued = await enqueue(target);
    expect(enqueued).toMatchObject({ connection_id: target.connectionId, status: 'queued' });
    const run = await detail(target, enqueued.sync_run_id);
    expect(run).toMatchObject({ sync_kind: 'on_demand', resync_seq: 0, window_end: before });
    expect((Date.parse(run.window_end) - Date.parse(run.window_start)) / 86_400_000 + 1).toBe(
      settings.sync_default_window_days,
    );
    const stored = await db
      .selectFrom('integration_sync_runs')
      .selectAll()
      .where('id', '=', run.id)
      .executeTakeFirstOrThrow();
    expect(stored).toMatchObject({
      mapping_id: target.mappingId,
      property_ref: target.propertyRef,
      project_id: target.projectId,
    });
  });

  it.each(['UTC', 'Asia/Kolkata', 'America/New_York'])(
    'saves and reads the same window days on a server in %s',
    async (zone) => {
      process.env.TZ = zone;
      const target = await seedTarget();
      const window = { window_start: daysAgo(10), window_end: daysAgo(6) };
      const { sync_run_id } = await enqueue(target, window);
      expect(await detail(target, sync_run_id)).toMatchObject(window);
      const saved = await db
        .selectFrom('integration_sync_runs')
        .select(['window_start', 'window_end'])
        .where('id', '=', sync_run_id)
        .executeTakeFirstOrThrow();
      expect(saved).toEqual({
        window_start: new Date(window.window_start),
        window_end: new Date(window.window_end),
      });
    },
  );

  it('stores explicit windows and clamps them to the configured history bound', async () => {
    const target = await seedTarget();
    const window = { window_start: daysAgo(10), window_end: daysAgo(6) };
    const first = await enqueue(target, window);
    expect(await detail(target, first.sync_run_id)).toMatchObject({
      ...window,
      row_count: 0,
      completed_at: null,
      error_code: '',
      error_detail: '',
    });
    const second = await enqueueSyncRun(db, {
      ...target,
      windowStart: '2020-01-01',
      windowEnd: '2026-01-01',
      syncKind: 'backfill',
    });
    const run = await detail(target, second.sync_run_id);
    expect(run.window_end).toBe('2026-01-01');
    expect((Date.parse(run.window_end) - Date.parse(run.window_start)) / 86_400_000 + 1).toBe(
      settings.sync_backfill_max_days,
    );
  });

  it.each([
    { window_start: '2026-07-05', window_end: '2026-07-01' },
    { window_start: '2026-07-01' },
    { window_start: '2026-02-30', window_end: '2026-03-01' },
  ])('rejects an invalid or incomplete window %j', async (body) => {
    const target = await seedTarget();
    const response = await request(target, '/sync', body, ownerId, 'POST');
    expect(response.status).toBe(422);
    expect(
      await db
        .selectFrom('integration_sync_runs')
        .select('id')
        .where('connection_id', '=', target.connectionId)
        .execute(),
    ).toEqual([]);
  });

  it('rejects a duplicate active window and bumps the revision after completion', async () => {
    const target = await seedTarget();
    const body = { window_start: daysAgo(10), window_end: daysAgo(8) };
    const first = await enqueue(target, body);
    const duplicate = await request(target, '/sync', body, ownerId, 'POST');
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toMatchObject({
      error: { code: 'sync_active_window_conflict' },
    });
    await db
      .updateTable('integration_sync_runs')
      .set({ status: 'succeeded', completed_at: new Date() })
      .where('id', '=', first.sync_run_id)
      .execute();
    const second = await enqueue(target, body);
    expect(second.sync_run_id).not.toBe(first.sync_run_id);
    expect(await detail(target, second.sync_run_id)).toMatchObject({
      resync_seq: 1,
      status: 'queued',
    });
    expect(await detail(target, first.sync_run_id)).toMatchObject({
      resync_seq: 0,
      status: 'succeeded',
    });
  });

  it('keeps one plain sync in flight per property, on demand or scheduled', async () => {
    const target = await seedTarget();
    const first = await enqueue(target);
    const repeat = await request(target, '/sync', undefined, ownerId, 'POST');
    expect(repeat.status).toBe(409);
    expect(await repeat.json()).toMatchObject({
      error: {
        code: 'sync_active_window_conflict',
        message: 'A sync is already running for this property',
      },
    });
    await expect(enqueueSyncRun(db, { ...target, syncKind: 'scheduled' })).rejects.toMatchObject({
      status: 409,
    });
    expect(
      (await enqueue(target, { window_start: daysAgo(5), window_end: daysAgo(5) })).status,
    ).toBe('queued');
    await db
      .updateTable('integration_sync_runs')
      .set({ status: 'succeeded', completed_at: new Date() })
      .where('mapping_id', '=', target.mappingId)
      .execute();
    expect((await enqueue(target)).sync_run_id).not.toBe(first.sync_run_id);
  });

  it('reports a finished run as processing while the project still rebuilds its reports', async () => {
    const target = await seedTarget();
    const enqueued = await enqueue(target);
    await db
      .updateTable('integration_sync_runs')
      .set({ status: 'succeeded', completed_at: new Date() })
      .where('id', '=', enqueued.sync_run_id)
      .execute();
    expect(await detail(target, enqueued.sync_run_id)).toMatchObject({
      status: 'succeeded',
      processing: false,
    });
    await enqueueTask(db, {
      workspaceId: target.workspaceId,
      projectId: target.projectId,
      kind: 'traffic_snapshot_refresh',
      payload: { window_start: '2026-07-01', window_end: '2026-07-03' },
      keyParts: [target.projectId, 'processing-test'],
      maxAttempts: 3,
    });
    expect((await detail(target, enqueued.sync_run_id)).processing).toBe(true);
    for (const [status, processing] of [
      ['failed', false],
      ['succeeded', true],
    ] as const) {
      await db
        .updateTable('integration_sync_runs')
        .set({ status })
        .where('id', '=', enqueued.sync_run_id)
        .execute();
      expect((await detail(target, enqueued.sync_run_id)).processing).toBe(processing);
    }
    await db
      .updateTable('analytics_tasks')
      .set({ status: 'succeeded' })
      .where('workspace_id', '=', target.workspaceId)
      .execute();
    expect((await detail(target, enqueued.sync_run_id)).processing).toBe(false);
  });

  it('reads one run and sums only its own immutable artifacts', async () => {
    const target = await seedTarget();
    const older = await enqueue(target, { window_start: daysAgo(10), window_end: daysAgo(8) });
    const newer = await enqueue(target, { window_start: daysAgo(7), window_end: daysAgo(5) });
    for (const count of [5, 7]) {
      await db
        .insertInto('integration_import_artifacts')
        .values({
          id: randomUUID(),
          sync_run_id: older.sync_run_id,
          connection_id: target.connectionId,
          workspace_id: target.workspaceId,
          provider: 'gsc',
          dataset: 'gsc_page_daily',
          query_snapshot: JSON.stringify({ startRow: count }),
          payload_hash: String(count).repeat(64),
          row_count: count,
          payload: JSON.stringify({ rows: [] }),
          fetched_at: new Date(),
          created_at: new Date(),
        })
        .execute();
    }
    expect((await detail(target, older.sync_run_id)).row_count).toBe(12);
    expect((await detail(target, newer.sync_run_id)).row_count).toBe(0);
  });

  it('re-reads only the late-data days after coverage, even past a failed history gap', async () => {
    const target = await seedTarget('bing');
    const yesterday = pinNextUtcHour(12)(-1);
    const daysBefore = (days: number) =>
      new Date(Date.parse(`${yesterday}T00:00:00Z`) - days * 86_400_000).toISOString().slice(0, 10);
    for (const [start, end, status] of [
      [daysBefore(120), daysBefore(91), 'succeeded'],
      [daysBefore(90), daysBefore(61), 'failed'],
      [daysBefore(60), daysBefore(5), 'succeeded'],
    ] as const) {
      const run = await enqueueSyncRun(db, {
        ...target,
        windowStart: start,
        windowEnd: end,
        syncKind: 'backfill',
      });
      await db
        .updateTable('integration_sync_runs')
        .set({ status })
        .where('id', '=', run.sync_run_id)
        .execute();
    }
    const lateDays = settings.sync_late_data_revision_days;
    for (const syncKind of ['on_demand', 'scheduled'] as const) {
      const queued = await enqueueSyncRun(db, { ...target, syncKind });
      const run = await detail(target, queued.sync_run_id);
      expect([run.window_start, run.window_end]).toEqual([daysBefore(5 + lateDays - 1), yesterday]);
      await db
        .updateTable('integration_sync_runs')
        .set({ status: 'cancelled' })
        .where('id', '=', queued.sync_run_id)
        .execute();
    }
  });

  it.each([
    ['America/Los_Angeles', 3, -2],
    ['Asia/Tokyo', 20, 0],
    [null, 11, -2],
  ])(
    'ends a GA4 property in zone %s at %s:00 UTC on its own yesterday, never its unfinished day',
    async (zone, hour, end) => {
      const target = await seedTarget('ga4');
      await db
        .updateTable('integration_property_mappings')
        .set({ reporting_timezone: zone })
        .where('id', '=', target.mappingId)
        .execute();
      const day = pinNextUtcHour(hour);
      const plain = await detail(target, (await enqueue(target)).sync_run_id);
      expect(plain.window_end).toBe(day(end));
      await db
        .updateTable('integration_sync_runs')
        .set({ status: 'cancelled' })
        .where('id', '=', plain.id)
        .execute();
      const explicit = await enqueue(target, {
        window_start: day(-3),
        window_end: day(1),
      });
      const run = await detail(target, explicit.sync_run_id);
      expect([run.window_start, run.window_end]).toEqual([day(-3), day(end)]);
    },
  );

  it('re-reads Search Console days until they are reported, within the finality bound', async () => {
    const target = await seedTarget();
    const day = pinNextUtcHour(12);
    const yesterday = day(-1);
    const covered = await enqueueSyncRun(db, {
      ...target,
      windowStart: day(-42),
      windowEnd: yesterday,
      syncKind: 'backfill',
    });
    const extracted = async (runId: string, status: 'succeeded' | 'failed') => {
      const run = await db
        .updateTable('integration_sync_runs')
        .set({ status })
        .where('id', '=', runId)
        .returning('resync_seq')
        .executeTakeFirstOrThrow();
      const artifactId = randomUUID();
      await db
        .insertInto('integration_import_artifacts')
        .values({
          id: artifactId,
          workspace_id: target.workspaceId,
          connection_id: target.connectionId,
          sync_run_id: runId,
          provider: 'gsc',
          dataset: 'gsc_day_daily',
          query_snapshot: JSON.stringify({}),
          payload: JSON.stringify({}),
          payload_hash: randomUUID(),
          extract_metadata: JSON.stringify({}),
          row_count: 1,
          fetched_at: new Date(),
          created_at: new Date(),
        })
        .execute();
      return { artifactId, revision: run.resync_seq };
    };
    const selected = await extracted(covered.sync_run_id, 'succeeded');
    const nextWindow = async () => {
      const queued = await enqueueSyncRun(db, {
        ...target,
        syncKind: 'scheduled',
      });
      const run = await detail(target, queued.sync_run_id);
      await db
        .updateTable('integration_sync_runs')
        .set({ status: 'cancelled' })
        .where('id', '=', queued.sync_run_id)
        .execute();
      return [run.window_start, run.window_end];
    };
    const reportedThrough = async (date: string, extract = selected) => {
      await db
        .insertInto('integration_metric_rows')
        .values({
          id: randomUUID(),
          workspace_id: target.workspaceId,
          project_id: target.projectId,
          provider: 'gsc',
          property_ref: target.propertyRef,
          dataset: 'gsc_day_daily',
          date,
          dimension_key: date,
          metrics: JSON.stringify({ clicks: 1, impressions: 2 }),
          source_artifact_id: extract.artifactId,
          resync_seq: extract.revision,
          importer_version: 'test-1',
          created_at: new Date(),
        })
        .execute();
      return nextWindow();
    };
    expect(await nextWindow()).toEqual([day(-10), yesterday]);
    expect(await reportedThrough(day(-38))).toEqual([day(-10), yesterday]);
    expect(await reportedThrough(day(-8))).toEqual([day(-7), yesterday]);
    const failed = await enqueueSyncRun(db, {
      ...target,
      windowStart: day(-7),
      windowEnd: yesterday,
    });
    expect(await reportedThrough(day(-2), await extracted(failed.sync_run_id, 'failed'))).toEqual([
      day(-7),
      yesterday,
    ]);
    expect(await reportedThrough(day(-2))).toEqual([day(-3), yesterday]);
  });

  it('hides unknown runs, mismatched connections, and another workspace', async () => {
    const target = await seedTarget();
    const enqueued = await enqueue(target);
    const other = await seedTarget('ga4');
    const foreignOwner = await fixtures.user();
    for (const [selected, suffix, user] of [
      [target, `/syncs/${randomUUID()}`, ownerId],
      [other, `/syncs/${enqueued.sync_run_id}`, ownerId],
      [target, `/syncs/${enqueued.sync_run_id}`, foreignOwner],
      [target, '/syncs/progress', foreignOwner],
    ] as const)
      expect((await request(selected, suffix, undefined, user)).status).toBe(404);
    expect((await request(target, '/sync', undefined, foreignOwner, 'POST')).status).toBe(404);
    const unknown = { ...target, connectionId: randomUUID() };
    expect((await request(unknown, '/syncs/progress')).status).toBe(404);
    expect((await request(unknown, `/syncs/${enqueued.sync_run_id}`)).status).toBe(404);
  });

  it('hides sync writes and projections from a non-member', async () => {
    const target = await seedTarget();
    for (const suffix of [`/syncs/${randomUUID()}`, '/syncs/progress'])
      expect((await request(target, suffix, undefined, null)).status).toBe(404);
    expect((await request(target, '/sync', undefined, null, 'POST')).status).toBe(404);
  });

  it('requires an active unambiguous property mapping', async () => {
    const target = await seedTarget();
    await db
      .updateTable('integration_property_mappings')
      .set({ status: 'disabled' })
      .where('id', '=', target.mappingId)
      .execute();
    const response = await request(target, '/sync', undefined, ownerId, 'POST');
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: 'sync_target_unresolved' } });
  });

  it('starts no sync for a deleted project and stops serving its runs and mapping', async () => {
    const target = await seedTarget();
    const { sync_run_id: runId } = await enqueue(target);
    await detail(target, runId);
    await markProjectDeleted(db, target, new Date());
    const refused = await request(target, '/sync', undefined, ownerId, 'POST');
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({ error: { code: 'sync_target_unresolved' } });
    expect((await request(target, `/syncs/${runId}`)).status).toBe(404);
    expect(await (await request(target, '/mappings')).json()).toEqual([]);
  });
});

describe('backfill projection and retry', () => {
  it('keeps no history distinct from zero imported windows and ignores on-demand work', async () => {
    const target = await seedTarget();
    await enqueue(target);
    expect(await progress(target)).toMatchObject({
      state: 'not_started',
      total_windows: 0,
      covered_from: null,
      covered_through: null,
    });
  });

  it.each([
    {
      statuses: ['succeeded', 'queued', 'failed'],
      state: 'importing',
      completed: 1,
      failed: 1,
      pending: 1,
    },
    { statuses: ['succeeded', 'failed'], state: 'partial', completed: 1, failed: 1, pending: 0 },
    {
      statuses: ['succeeded', 'succeeded'],
      state: 'complete',
      completed: 2,
      failed: 0,
      pending: 0,
    },
  ])(
    'projects $state from window outcomes without mixing connections',
    async ({ statuses, state, completed, failed, pending }) => {
      const target = await seedTarget();
      const other = await seedTarget('ga4');
      await seedHistory(target, statuses);
      const result = await progress(target);
      expect(result).toMatchObject({
        state,
        total_windows: statuses.length,
        completed_windows: completed,
        failed_windows: failed,
        pending_windows: pending,
        covered_through: '2026-07-31',
      });
      expect(await progress(other)).toMatchObject({ state: 'not_started', total_windows: 0 });
    },
  );

  it('stops coverage at a failed middle window and resumes it along with the older history', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-08-02T12:00:00Z') });
    const target = await seedTarget();
    await seedHistory(target, ['succeeded', 'failed', 'succeeded']);
    expect(await progress(target)).toMatchObject({
      state: 'partial',
      covered_from: '2026-05-09',
      covered_through: '2026-06-05',
    });
    await enqueueHistoryBackfill(db, target);
    const queued = await db
      .selectFrom('integration_sync_runs')
      .select(sql<string>`window_end::text`.as('through'))
      .where('connection_id', '=', target.connectionId)
      .where('status', '=', 'queued')
      .orderBy('window_end')
      .execute();
    // The failed window again, and what the provider keeps before the first import.
    expect(queued).toEqual([{ through: '2026-05-08' }, { through: '2026-07-03' }]);
    await enqueueHistoryBackfill(db, target);
    expect(
      await db
        .selectFrom('integration_sync_runs')
        .select('id')
        .where('connection_id', '=', target.connectionId)
        .execute(),
    ).toHaveLength(5);
    await db
      .updateTable('integration_sync_runs')
      .set({ status: 'succeeded' })
      .where('connection_id', '=', target.connectionId)
      .where('status', '=', 'queued')
      .execute();
    expect(await progress(target)).toMatchObject({
      state: 'complete',
      total_windows: 4,
      failed_windows: 0,
      covered_through: '2026-07-31',
    });
  });

  it('queues the free history allowance once and preserves the frozen property', async () => {
    const target = await seedTarget();
    await enqueueHistoryBackfill(db, target);
    const runs = await db
      .selectFrom('integration_sync_runs')
      .select([
        sql<string>`window_start::text`.as('window_start'),
        sql<string>`window_end::text`.as('window_end'),
      ])
      .where('connection_id', '=', target.connectionId)
      .execute();
    expect(runs.length).toBeGreaterThan(0);
    const totalDays = runs.reduce(
      (sum, run) =>
        sum + (Date.parse(run.window_end) - Date.parse(run.window_start)) / 86_400_000 + 1,
      0,
    );
    expect(totalDays).toBe(settings.sync_backfill_max_days);
    await enqueueHistoryBackfill(db, target);
    expect((await progress(target)).total_windows).toBe(runs.length);
  });
});
