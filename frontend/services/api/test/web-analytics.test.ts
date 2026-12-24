import { webAnalyticsReportSchema } from '@citeladder/contracts/web-analytics';
import { randomUUID } from 'node:crypto';

import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { readWebAnalytics } from '../src/web-analytics/read.ts';
import {
  createWebAnalyticsView,
  deleteWebAnalyticsView,
  listWebAnalyticsViews,
} from '../src/web-analytics/views.ts';
import { refreshWebAnalyticsSnapshot } from '../src/web-analytics/snapshot.ts';
import { Fixtures, testDatabase } from './support.ts';
import { importSeed, metric, requests, task, tenant, type Tenant } from './traffic-fixtures.ts';

const db = testDatabase();
const fixtures = new Fixtures(db);
const context = { db, maxAttempts: 3, checkCancelled: async () => {} };
let t: Tenant;

beforeEach(async () => {
  t = await tenant(db, fixtures);
});
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

async function secondProperty(
  seed: Awaited<ReturnType<typeof importSeed>>,
  row: { dataset: string; date: string; values: string[]; metrics: Record<string, number> },
) {
  const run = await db
    .selectFrom('integration_sync_runs')
    .selectAll()
    .where('id', '=', seed.syncRunId)
    .executeTakeFirstOrThrow();
  const runId = randomUUID();
  await db
    .insertInto('integration_sync_runs')
    .values({
      ...run,
      id: runId,
      property_ref: 'properties/second',
      resync_seq: run.resync_seq + 1,
      idempotency_key: runId,
    })
    .execute();
  const artifact = await db
    .selectFrom('integration_import_artifacts')
    .selectAll()
    .where('id', '=', seed.artifactId)
    .executeTakeFirstOrThrow();
  const artifactId = randomUUID();
  await db
    .insertInto('integration_import_artifacts')
    .values({ ...artifact, id: artifactId, sync_run_id: runId, dataset: row.dataset })
    .execute();
  await db
    .insertInto('integration_metric_rows')
    .values({
      id: randomUUID(),
      workspace_id: seed.workspaceId,
      project_id: seed.projectId,
      property_ref: 'properties/second',
      provider: 'ga4',
      dataset: row.dataset,
      date: row.date,
      dimension_key: row.values.join(' | '),
      metrics: JSON.stringify(row.metrics),
      source_artifact_id: artifactId,
      resync_seq: run.resync_seq + 1,
      importer_version: 'test-1',
      created_at: new Date(),
    })
    .execute();
}

async function seedGa4() {
  const seed = await importSeed(db, t, 'ga4_site_daily');
  const row = (dataset: string, date: string, values: string[], metrics: Record<string, number>) =>
    metric(db, seed, { dataset, date, values, metrics });
  await row('ga4_site_daily', '2026-07-27', ['20260727'], {
    sessions: 10,
    totalUsers: 8,
    screenPageViews: 30,
    engagedSessions: 6,
    userEngagementDuration: 600,
  });
  await row('ga4_site_daily', '2026-07-28', ['20260728'], {
    sessions: 4,
    totalUsers: 4,
    screenPageViews: 6,
    engagedSessions: 1,
    userEngagementDuration: 100,
  });
  await row('ga4_channel_daily', '2026-07-27', ['Organic Search', '20260727'], {
    sessions: 10,
    engagedSessions: 6,
    keyEvents: 0,
  });
  await row('ga4_channel_daily', '2026-07-28', ['Referral', '20260728'], {
    sessions: 4,
    engagedSessions: 1,
    keyEvents: 0,
  });
  await row('ga4_site_window_30d', '2026-07-28', [''], { totalUsers: 11, sessions: 14 });
  await row('ga4_page_window_30d', '2026-07-28', ['/pricing'], {
    sessions: 9,
    totalUsers: 7,
    screenPageViews: 12,
    engagedSessions: 5,
  });
  await row('ga4_city_window_30d', '2026-07-28', ['London', 'United Kingdom'], {
    sessions: 5,
    totalUsers: 4,
    screenPageViews: 9,
    engagedSessions: 2,
  });
  await secondProperty(seed, {
    dataset: 'ga4_city_window_30d',
    date: '2026-07-28',
    values: ['London', 'United Kingdom'],
    metrics: { sessions: 3, totalUsers: 2, screenPageViews: 1, engagedSessions: 2 },
  });
  await row('ga4_source_window_30d', '2026-07-28', ['google'], {
    sessions: 14,
    totalUsers: 9,
    screenPageViews: 30,
    engagedSessions: 7,
  });
}

async function seedChannels() {
  const seed = await importSeed(db, t, 'ga4_site_daily');
  const row = (dataset: string, values: string[], metrics: Record<string, number>) =>
    metric(db, seed, { dataset, date: '2026-07-28', values, metrics });
  await row('ga4_site_daily', ['20260728'], { sessions: 12, totalUsers: 9 });
  await row('ga4_channel_daily', ['Organic Search', '20260728'], { sessions: 8 });
  await row('ga4_channel_daily', ['Referral', '20260728'], { sessions: 4 });
  await row('ga4_channel_window_30d', ['Organic Search'], {
    sessions: 8,
    totalUsers: 6,
    screenPageViews: 20,
    engagedSessions: 4,
  });
  await row('ga4_channel_window_30d', ['Referral'], { sessions: 4, totalUsers: 3 });
  await row('ga4_channel_campaign_window_30d', ['Organic Search', 'Spring | Sale'], {
    sessions: 5,
    totalUsers: 4,
    screenPageViews: 7,
    engagedSessions: 1,
  });
  await row('ga4_channel_campaign_window_30d', ['Referral', 'Spring | Sale'], { sessions: 2 });
}

describe('web analytics snapshot', () => {
  it('stores one report per channel, built only from that channel’s rows', async () => {
    await seedChannels();
    await refreshWebAnalyticsSnapshot(await task(db, t, 'web_analytics_snapshot_refresh'), context);
    const scope = { workspaceId: t.workspaceId, projectId: t.projectId, range: '30d' } as const;
    const all = await readWebAnalytics(db, scope);
    const organic = await readWebAnalytics(db, { ...scope, channel: 'Organic Search' });
    const unknown = await readWebAnalytics(db, { ...scope, channel: 'Email' });
    if (all.kind !== 'ready' || organic.kind !== 'ready') throw new Error('expected reports');
    expect([all.channel, all.channel_options, organic.channel, unknown.kind]).toEqual([
      null,
      ['Organic Search', 'Referral'],
      'Organic Search',
      'not_synced',
    ]);
    expect(organic.totals).toEqual({
      visitors: 6,
      visits: 8,
      views: 20,
      engagement_rate: 0.5,
      average_session_seconds: null,
    });
    expect(organic.trend.at(-1)).toEqual({
      date: '2026-07-28',
      visitors: null,
      visits: 8,
      views: null,
    });
    expect([organic.breakdowns.campaign, organic.breakdowns.country]).toEqual([
      {
        kind: 'ready',
        rows: [
          {
            key: 'Spring | Sale',
            label: 'Spring | Sale',
            visitors: 4,
            visits: 5,
            views: 7,
            engagement_rate: 0.2,
          },
        ],
        total_rows: 1,
        capped: false,
      },
      { kind: 'not_synced' },
    ]);
  });

  it('redacts secret path segments from both page breakdowns and merges their rows', async () => {
    const seed = await importSeed(db, t, 'ga4_site_daily');
    const row = (dataset: string, values: string[], sessions: number) =>
      metric(db, seed, { dataset, date: '2026-07-28', values, metrics: { sessions } });
    await row('ga4_channel_window_30d', ['Email'], 7);
    const paths: [string, number][] = [
      ['/magic-link/first', 1],
      ['/magic%2Dlink/second', 2],
      ['/%zz/magic%2Dlink/third', 8],
      ['/caf%C3%A9', 4],
    ];
    for (const [path, sessions] of paths) {
      await row('ga4_page_window_30d', [path], sessions);
      await row('ga4_channel_page_window_30d', ['Email', path], sessions);
    }
    await refreshWebAnalyticsSnapshot(await task(db, t, 'web_analytics_snapshot_refresh'), context);
    for (const channel of [undefined, 'Email']) {
      const report = await readWebAnalytics(db, {
        ...t,
        range: '30d',
        ...(channel && { channel }),
      });
      if (report.kind !== 'ready') throw new Error('Expected a stored report');
      const { page } = report.breakdowns;
      if (page.kind !== 'ready') throw new Error('Expected a page breakdown');
      expect(page.rows.map((r) => [r.key, r.label, r.visits])).toEqual([
        ['/%zz/magic-link/[redacted]', '/%zz/magic-link/[redacted]', 8],
        ['/caf%C3%A9', '/caf%C3%A9', 4],
        ['/magic-link/[redacted]', '/magic-link/[redacted]', 3],
      ]);
    }
  });
  it('projects GA4 rows into preset reports that keep unknown apart from zero', async () => {
    await seedGa4();
    await refreshWebAnalyticsSnapshot(await task(db, t, 'web_analytics_snapshot_refresh'), context);
    const scope = { workspaceId: t.workspaceId, projectId: t.projectId };
    const month = await readWebAnalytics(db, { ...scope, range: '30d' });
    const quarter = await readWebAnalytics(db, { ...scope, range: '90d' });
    if (month.kind !== 'ready' || quarter.kind !== 'ready') throw new Error('expected reports');
    expect([month.window_start, month.window_end]).toEqual(['2026-06-29', '2026-07-28']);
    expect(month.totals).toEqual({
      visitors: 11,
      visits: 14,
      views: 36,
      engagement_rate: 0.5,
      average_session_seconds: 50,
    });
    expect(quarter.totals.visitors).toBeNull();
    expect(month.breakdowns.channel).toEqual({
      kind: 'ready',
      rows: [
        {
          key: 'Organic Search',
          label: 'Organic Search',
          visitors: null,
          visits: 10,
          views: null,
          engagement_rate: 0.6,
        },
        {
          key: 'Referral',
          label: 'Referral',
          visitors: null,
          visits: 4,
          views: null,
          engagement_rate: 0.25,
        },
      ],
      total_rows: 2,
      capped: false,
    });
    expect(month.channel_trend.map((line) => [line.key, line.visits.slice(-3)])).toEqual([
      ['Organic Search', [null, 10, 0]],
      ['Referral', [null, 0, 4]],
    ]);
    expect(month.breakdowns.page).toMatchObject({
      rows: [{ key: '/pricing', visitors: 7, visits: 9, views: 12 }],
    });
    expect(quarter.breakdowns.page).toEqual({ kind: 'not_synced' });
    expect(month.breakdowns.source).toMatchObject({
      rows: [{ key: 'google', visitors: 9, visits: 14, views: 30, engagement_rate: 0.5 }],
    });
    expect([month.breakdowns.city, month.breakdowns.country]).toEqual([
      {
        kind: 'ready',
        rows: [
          {
            key: 'London | United Kingdom',
            label: 'London, United Kingdom',
            visitors: 6,
            visits: 8,
            views: 10,
            engagement_rate: 0.5,
          },
        ],
        total_rows: 1,
        capped: false,
      },
      { kind: 'not_synced' },
    ]);
  });

  it('ranks a long daily source list without loading every source, and counts them all', async () => {
    const seed = await importSeed(db, t, 'ga4_site_daily');
    await metric(db, seed, { date: '2026-07-28', metrics: { sessions: 500 } });
    const visit = (source: string, date: string, metrics: Record<string, unknown>) =>
      metric(db, seed, {
        dataset: 'ga4_source_medium_daily',
        date,
        values: [source, 'referral', date],
        metrics,
      });
    for (let i = 0; i < 104; i++)
      await visit(`tail-${String(i).padStart(3, '0')}`, '2026-07-28', { sessions: 1 });
    await visit('google', '2026-07-26', { sessions: 5, engagedSessions: 4 });
    await visit('google', '2026-07-28', { sessions: 3, engagedSessions: 2 });
    await visit('unread', '2026-07-28', { sessions: 'n/a' });
    const read: unknown[] = [];
    const recorded = db.withPlugin({
      transformQuery: ({ node }) => node,
      transformResult: async ({ result }) => {
        read.push(...result.rows);
        return result;
      },
    });
    await refreshWebAnalyticsSnapshot(await task(db, t, 'web_analytics_snapshot_refresh'), {
      ...context,
      db: recorded,
    });
    const report = await readWebAnalytics(db, { ...t, range: '30d' });
    if (report.kind !== 'ready') throw new Error('Expected a stored report');
    const source = report.breakdowns.source;
    if (source.kind !== 'ready') throw new Error('Expected a source breakdown');
    expect([source.total_rows, source.rows.length]).toEqual([106, 100]);
    expect(source.rows.slice(0, 2)).toMatchObject([
      { key: 'google', visits: 8, engagement_rate: 0.75 },
      { key: 'tail-000', visits: 1, engagement_rate: 0 },
    ]);
    expect(report.source_trend[0]?.key).toBe('google');
    expect(report.source_trend[0]?.visits.slice(-3)).toEqual([5, null, 3]);
    expect(JSON.stringify(read)).toContain('tail-098');
    expect(JSON.stringify(read)).not.toContain('tail-099');
  });
  it('serves a project only to its own workspace', async () => {
    await seedGa4();
    await refreshWebAnalyticsSnapshot(await task(db, t, 'web_analytics_snapshot_refresh'), context);
    const own = await requests(db, t)('web-analytics?range=30d');
    const outsider = await tenant(db, fixtures);
    const foreign = await requests(db, outsider)('web-analytics?range=30d', {
      project: t.projectId,
    });
    expect([
      own.response.status,
      webAnalyticsReportSchema.parse(own.body).kind,
      foreign.response.status,
    ]).toEqual([200, 'ready', 404]);
  });
});

describe('web analytics saved views', () => {
  const view = {
    name: 'Organic campaigns',
    range: '90d',
    channel: 'Organic Search',
    path: '/web-analytics/sources',
    tab: 'campaign',
  } as const;

  it('keeps names unique per project and hides views from other workspaces', async () => {
    const scope = { workspaceId: t.workspaceId, projectId: t.projectId };
    const created = await createWebAnalyticsView(db, scope, view);
    const duplicate = await createWebAnalyticsView(db, scope, view).catch(
      (error: { status?: number }) => error.status,
    );
    const outsider = await tenant(db, fixtures);
    const foreignScope = { workspaceId: outsider.workspaceId, projectId: t.projectId };
    const foreignList = await listWebAnalyticsViews(db, foreignScope);
    const foreignDelete = await deleteWebAnalyticsView(db, foreignScope, created.id).catch(
      (error: { status?: number }) => error.status,
    );
    expect([
      duplicate,
      foreignList.items,
      foreignDelete,
      (await listWebAnalyticsViews(db, scope)).items,
    ]).toEqual([409, [], 404, [{ ...view, id: created.id, created_at: created.created_at }]]);
    await deleteWebAnalyticsView(db, scope, created.id);
    expect((await listWebAnalyticsViews(db, scope)).items).toEqual([]);
  });

  it('saves views over HTTP only into the caller’s own project', async () => {
    const own = await requests(db, t)('web-analytics/views', { method: 'POST', body: view });
    const outsider = await tenant(db, fixtures);
    const foreign = await requests(db, outsider)('web-analytics/views', {
      method: 'POST',
      body: view,
      project: t.projectId,
    });
    expect([own.response.status, foreign.response.status]).toEqual([201, 404]);
  });
});
