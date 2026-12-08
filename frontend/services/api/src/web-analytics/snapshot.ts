import { randomUUID } from 'node:crypto';

import { addDays } from '../calendar-days.ts';
import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { partitionAnchor } from '../integrations/partitions.ts';
import { requireProject, taskProject, type Executor } from '../queue/executor.ts';
import {
  NOT_SYNCED,
  dailyBreakdown,
  days,
  importState,
  importedWindows,
  merged,
  metric,
  metricRows,
  rate,
  windowBreakdown,
  type Breakdown,
  type MetricRow,
  type Scope,
  type StoredReport,
} from './rows.ts';

const config = policy.analytics.web_analytics;
const separator = policy.integrations.dimension_separator;

type BreakdownKind = keyof typeof config.breakdown_window_datasets;
type CrossedKind = keyof typeof config.channel_window_datasets;
type PresetScope = Scope & { presetDays: number };
type Loaded = Awaited<ReturnType<typeof loadPreset>>;

async function loadRows(db: Database, scope: Scope, datasets: readonly string[]) {
  const loaded = await Promise.all(
    datasets.map(async (dataset) => [dataset, await metricRows(db, scope, dataset)] as const),
  );
  return new Map(loaded);
}

async function loadPreset(db: Database, scope: PresetScope) {
  const windowDataset = (name: string) => `${name}_${scope.presetDays}d`;
  const atEnd = { ...scope, start: scope.end };
  const breakdownDatasets = Object.values(config.breakdown_window_datasets).map(windowDataset);
  const crossedDatasets = Object.values(config.channel_window_datasets).map(windowDataset);
  const windows = [...breakdownDatasets, ...crossedDatasets];
  const [siteRows, siteWindow, channels, sources, imported, windowRows, state] = await Promise.all([
    metricRows(db, scope, config.site_daily_dataset),
    metricRows(db, atEnd, windowDataset(config.site_window_dataset)),
    metricRows(db, scope, config.channel_dataset),
    metricRows(db, scope, config.source_dataset),
    importedWindows(db, scope, windows),
    loadRows(db, atEnd, windows),
    importState(db, scope, [
      config.site_daily_dataset,
      config.channel_dataset,
      config.source_dataset,
      ...windows,
    ]),
  ]);
  const site = merged(siteRows, (row) => row.day);
  const axis = days(scope.start, scope.end);
  const measured = new Set(site.map((row) => row.day));
  const windowed = (name: string) => {
    const dataset = windowDataset(name);
    return imported.has(dataset) ? { template: name, rows: windowRows.get(dataset) ?? [] } : null;
  };
  return { scope, site, siteWindow, channels, sources, state, axis, measured, windowed };
}

function header(loaded: Loaded, channel: string | null, options: readonly string[]) {
  return {
    window_start: loaded.scope.start,
    window_end: loaded.scope.end,
    synced_at: loaded.state.syncedAt?.toISOString() ?? null,
    capped: loaded.state.capped,
    channel,
    channel_options: [...options],
  };
}

function channelOptions(loaded: Loaded): string[] {
  const window = loaded.windowed(config.breakdown_window_datasets.channel);
  if (window === null) return [];
  return windowBreakdown(window.rows, window)
    .rows.map((row) => row.key)
    .filter((key) => key !== '')
    .slice(0, config.filter_channels_max);
}

function siteReport(loaded: Loaded, options: readonly string[]): StoredReport {
  const { site, siteWindow, axis, measured } = loaded;
  const siteByDay = new Map(site.map((row) => [row.day, row.metrics]));
  const sum = (name: string) =>
    site.length ? site.reduce((total, row) => total + metric(row.metrics, name), 0) : null;
  const visits = sum('sessions');
  const engaged = sum('engagedSessions');
  const duration = sum('userEngagementDuration');
  const channel = dailyBreakdown(loaded.channels, measured, axis);
  const source = dailyBreakdown(loaded.sources, measured, axis);
  const breakdown = (kind: BreakdownKind, fallback: Breakdown = NOT_SYNCED): Breakdown => {
    const window = loaded.windowed(config.breakdown_window_datasets[kind]);
    return window === null ? fallback : windowBreakdown(window.rows, window);
  };
  const [visitorsRow] = merged(siteWindow, () => '');
  return {
    ...header(loaded, null, options),
    totals: {
      visitors: visitorsRow ? metric(visitorsRow.metrics, 'totalUsers') : null,
      visits,
      views: sum('screenPageViews'),
      engagement_rate: visits === null || engaged === null ? null : rate(engaged, visits),
      average_session_seconds:
        visits === null || duration === null || visits === 0 ? null : duration / visits,
    },
    trend: axis.map((day) => {
      const metrics = siteByDay.get(day);
      return metrics === undefined
        ? { date: day, visitors: null, visits: null, views: null }
        : {
            date: day,
            visitors: metric(metrics, 'totalUsers'),
            visits: metric(metrics, 'sessions'),
            views: metric(metrics, 'screenPageViews'),
          };
    }),
    channel_trend: channel.trend,
    source_trend: source.trend,
    breakdowns: {
      channel: breakdown('channel', channel.breakdown),
      source: breakdown('source', source.breakdown),
      page: breakdown('page'),
      medium: breakdown('medium'),
      campaign: breakdown('campaign'),
      term: breakdown('term'),
      content: breakdown('content'),
      country: breakdown('country'),
      city: breakdown('city'),
      browser: breakdown('browser'),
      operating_system: breakdown('operating_system'),
      device: breakdown('device'),
    },
  };
}

function channelVisits(loaded: Loaded, channel: string): (number | null)[] {
  const byDay = new Map<string, number>();
  for (const row of loaded.channels.filter((candidate: MetricRow) => candidate.key === channel))
    byDay.set(row.day, (byDay.get(row.day) ?? 0) + metric(row.metrics, 'sessions'));
  return loaded.axis.map((day) => byDay.get(day) ?? (loaded.measured.has(day) ? 0 : null));
}

function channelReport(
  loaded: Loaded,
  filter: Readonly<{ channel: string; options: readonly string[] }>,
): StoredReport {
  const { channel } = filter;
  const prefix = `${channel}${separator}`;
  const channelWindow = loaded.windowed(config.breakdown_window_datasets.channel);
  const own = channelWindow
    ? windowBreakdown(
        channelWindow.rows.filter((row) => row.dimensions === channel),
        channelWindow,
      )
    : NOT_SYNCED;
  const [totals] = own.kind === 'ready' ? own.rows : [];
  const crossed = (kind: CrossedKind): Breakdown => {
    const window = loaded.windowed(config.channel_window_datasets[kind]);
    return window === null ? NOT_SYNCED : windowBreakdown(window.rows, { ...window, prefix });
  };
  const visits = channelVisits(loaded, channel);
  return {
    ...header(loaded, channel, filter.options),
    totals: {
      visitors: totals?.visitors ?? null,
      visits: totals?.visits ?? null,
      views: totals?.views ?? null,
      engagement_rate: totals?.engagement_rate ?? null,
      average_session_seconds: null,
    },
    trend: loaded.axis.map((day, index) => ({
      date: day,
      visitors: null,
      visits: visits[index] ?? null,
      views: null,
    })),
    channel_trend: [{ key: channel, label: channel || '(not set)', visits }],
    source_trend: [],
    breakdowns: {
      channel: own,
      source: crossed('source'),
      page: crossed('page'),
      medium: crossed('medium'),
      campaign: crossed('campaign'),
      term: crossed('term'),
      content: crossed('content'),
      country: crossed('country'),
      city: crossed('city'),
      browser: crossed('browser'),
      operating_system: crossed('operating_system'),
      device: crossed('device'),
    },
  };
}

async function saveReports(
  db: Database,
  snapshot: Readonly<{
    scope: PresetScope;
    reports: readonly { channel: string; report: StoredReport }[];
    taskId: string;
  }>,
) {
  const { scope } = snapshot;
  const createdAt = new Date();
  await db
    .insertInto('web_analytics_snapshots')
    .values(
      snapshot.reports.map(({ channel, report }) => ({
        id: randomUUID(),
        workspace_id: scope.workspaceId,
        project_id: scope.projectId,
        preset_window_days: scope.presetDays,
        channel,
        window_start: new Date(`${scope.start}T00:00:00Z`),
        window_end: new Date(`${scope.end}T00:00:00Z`),
        report: JSON.stringify(report),
        source_revision: snapshot.taskId,
        formula_version: config.formula_version,
        created_at: createdAt,
      })),
    )
    .onConflict((conflict) =>
      conflict
        .columns(['workspace_id', 'project_id', 'preset_window_days', 'channel'])
        .doUpdateSet({
          window_start: (eb) => eb.ref('excluded.window_start'),
          window_end: (eb) => eb.ref('excluded.window_end'),
          report: (eb) => eb.ref('excluded.report'),
          source_revision: (eb) => eb.ref('excluded.source_revision'),
          formula_version: (eb) => eb.ref('excluded.formula_version'),
          created_at: (eb) => eb.ref('excluded.created_at'),
        }),
    )
    .execute();
}

export const refreshWebAnalyticsSnapshot: Executor = async (task, { db }) => {
  requireProject(task);
  const projectId = await taskProject(db, task);
  const workspaceId = task.workspace_id;
  const anchor = await partitionAnchor(db, workspaceId, projectId, config.site_daily_dataset);
  if (anchor === null) return;
  for (const presetDays of policy.analytics.snapshot_window_days) {
    const scope = {
      workspaceId,
      projectId,
      start: addDays(anchor, -(presetDays - 1)),
      end: anchor,
      presetDays,
    };
    const loaded = await loadPreset(db, scope); // NOSONAR
    const options = channelOptions(loaded);
    const reports = [
      { channel: '', report: siteReport(loaded, options) },
      ...options.map((channel) => ({
        channel,
        report: channelReport(loaded, { channel, options }),
      })),
    ];
    await saveReports(db, { scope, reports, taskId: task.id }); // NOSONAR
    await db // NOSONAR
      .deleteFrom('web_analytics_snapshots')
      .where('workspace_id', '=', workspaceId)
      .where('project_id', '=', projectId)
      .where('preset_window_days', '=', presetDays)
      .where(
        'channel',
        'not in',
        reports.map((entry) => entry.channel),
      )
      .execute();
  }
};
