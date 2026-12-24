import type {
  webAnalyticsReportSchema,
  webAnalyticsRowSchema,
} from '@citeladder/contracts/web-analytics';
import { sql } from 'kysely';
import type { z } from 'zod';

import { addDays } from '../calendar-days.ts';
import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { isRecord } from '../db/json.ts';
import {
  inPartition,
  partitionBatches,
  selectedPartition,
  selectedPartitions,
  type SelectedPartition,
} from '../integrations/partitions.ts';
import { redactedPath } from '../page-identity.ts';

const config = policy.analytics.web_analytics;
const separator = policy.integrations.dimension_separator;

type Ready = Extract<z.input<typeof webAnalyticsReportSchema>, { kind: 'ready' }>;
export type StoredReport = Omit<Ready, 'kind' | 'project_id' | 'range'>;
type Row = z.input<typeof webAnalyticsRowSchema>;
export type Scope = Readonly<{
  workspaceId: string;
  projectId: string;
  start: string;
  end: string;
}>;
export type MetricRow = Readonly<{
  day: string;
  key: string;
  dimensions: string;
  metrics: unknown;
}>;
export type Breakdown = StoredReport['breakdowns']['page'];

const dimensionCount = new Map(
  Object.values(policy.integrations.datasets).map((dataset) => [
    dataset.dataset,
    dataset.dimensions.length,
  ]),
);

const pageDatasets: ReadonlySet<string> = new Set(
  Object.values(policy.integrations.datasets)
    .filter((dataset) => dataset.dimensions.at(-1) === 'pagePath')
    .map((dataset) => dataset.dataset),
);

export const NOT_SYNCED = { kind: 'not_synced' } as const;

export function metric(metrics: unknown, name: string): number {
  const value = isRecord(metrics) ? metrics[name] : undefined;
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

export function rate(part: number, whole: number): number | null {
  return whole > 0 ? Math.min(1, part / whole) : null;
}

export function days(start: string, end: string): string[] {
  const out: string[] = [];
  for (let day = start; day <= end; day = addDays(day, 1)) out.push(day);
  return out;
}

export async function metricRows(
  db: Database,
  scope: Scope,
  dataset: string,
): Promise<MetricRow[]> {
  const size = policy.traffic.TRAFFIC_PARTITION_READ_ROWS;
  const fetch = (
    partition: SelectedPartition,
    after: { id: string; dimension_key: string } | null,
  ) =>
    db
      .selectFrom('integration_metric_rows as row')
      .select([
        'row.id',
        'row.dimension_key',
        sql<string>`to_char(row.date, 'YYYY-MM-DD')`.as('day'),
        sql<string>`split_part(row.dimension_key, ${separator}, 1)`.as('key'),
        'row.metrics',
      ])
      .where('row.workspace_id', '=', scope.workspaceId)
      .where('row.project_id', '=', scope.projectId)
      .where(inPartition(partition, after, 'row'))
      .orderBy('row.dimension_key')
      .orderBy('row.id')
      .limit(size)
      .execute();
  const partitions = await selectedPartitions(db, { ...scope, datasets: [dataset] });
  const rows: MetricRow[] = [];
  for await (const batch of partitionBatches(partitions, fetch, size))
    for (const { id: _id, dimension_key: dimensions, ...row } of batch.rows)
      rows.push({ ...row, dimensions });
  return rows;
}

export type DailyVisits = Readonly<{
  rows: readonly { key: string; visits: number; engaged: number }[];
  total: number;
  byDay: ReadonlyMap<string, ReadonlyMap<string, number>>;
}>;

export async function dailyVisits(
  db: Database,
  scope: Scope,
  input: Readonly<{ dataset: string; keys: readonly string[] }>,
): Promise<DailyVisits> {
  const amount = (name: string) =>
    sql<number>`sum(case when jsonb_typeof(row.metrics->${name}::text) = 'number'
      then (row.metrics->>${name}::text)::double precision else 0 end)`;
  const key = sql<string>`split_part(row.dimension_key, ${sql.lit(separator)}, 1)`;
  const imported = db
    .selectFrom('integration_metric_rows as row')
    .select([key.as('key'), amount('sessions').as('visits')])
    .where('row.workspace_id', '=', scope.workspaceId)
    .where('row.project_id', '=', scope.projectId)
    .where('row.dataset', '=', input.dataset)
    .where('row.date', '>=', sql<Date>`${scope.start}::date`)
    .where('row.date', '<=', sql<Date>`${scope.end}::date`)
    .where(selectedPartition(scope, 'row'));
  const totals = await imported
    .select([
      amount('engagedSessions').as('engaged'),
      sql<number>`(count(*) over ())::integer`.as('total'),
    ])
    .groupBy(key)
    .orderBy('visits', 'desc')
    .orderBy(sql`${key} collate "C"`)
    .limit(config.breakdown_rows)
    .execute();
  const trended = [
    ...new Set([...totals.slice(0, config.trend_series).map((row) => row.key), ...input.keys]),
  ];
  const daily = await imported
    .select(sql<string>`to_char(row.date, 'YYYY-MM-DD')`.as('day'))
    .where(sql<boolean>`${key} = any(${trended}::text[])`)
    .groupBy([key, 'row.date'])
    .execute();
  const byDay = new Map<string, Map<string, number>>();
  for (const row of daily) {
    const visits = byDay.get(row.key) ?? new Map<string, number>();
    byDay.set(row.key, visits.set(row.day, row.visits));
  }
  return { rows: totals, total: totals[0]?.total ?? 0, byDay };
}

export function visitTrend(
  visits: DailyVisits,
  key: string,
  days: Readonly<{ measured: ReadonlySet<string>; axis: readonly string[] }>,
): (number | null)[] {
  const byDay = visits.byDay.get(key);
  return days.axis.map((day) => byDay?.get(day) ?? (days.measured.has(day) ? 0 : null));
}

export function dailyBreakdown(
  visits: DailyVisits,
  days: Readonly<{ measured: ReadonlySet<string>; axis: readonly string[] }>,
) {
  const breakdown = {
    kind: 'ready' as const,
    rows: visits.rows.map((row): Row => ({
      key: row.key,
      label: row.key || '(not set)',
      visitors: null,
      visits: row.visits,
      views: null,
      engagement_rate: rate(row.engaged, row.visits),
    })),
    total_rows: visits.total,
    capped: false,
  };
  const trend = visits.rows.slice(0, config.trend_series).map(({ key }) => ({
    key,
    label: key || '(not set)',
    visits: visitTrend(visits, key, days),
  }));
  return { breakdown, trend };
}

export function merged(rows: readonly MetricRow[], keyOf: (row: MetricRow) => string): MetricRow[] {
  const groups = new Map<string, { row: MetricRow; metrics: Record<string, number> }>();
  for (const row of rows) {
    const group = groups.get(keyOf(row)) ?? { row, metrics: {} };
    if (isRecord(row.metrics))
      for (const name of Object.keys(row.metrics))
        group.metrics[name] = (group.metrics[name] ?? 0) + metric(row.metrics, name);
    groups.set(keyOf(row), group);
  }
  return [...groups.values()].map(({ row, metrics }) => ({ ...row, metrics }));
}

function windowLabel(dimensions: string, composite: boolean): string {
  if (!composite) return dimensions || '(not set)';
  return dimensions
    .split(separator)
    .map((part) => part || '(not set)')
    .join(', ');
}

export function windowBreakdown(
  rows: readonly MetricRow[],
  options: Readonly<{ template: string; prefix?: string }>,
) {
  const prefix = options.prefix ?? '';
  const shown = (dimensions: string) =>
    pageDatasets.has(options.template) ? redactedPath(dimensions) : dimensions;
  const composite = (dimensionCount.get(options.template) ?? 1) - (prefix ? 1 : 0) > 1;
  const sorted = merged(
    rows
      .filter((row) => row.dimensions.startsWith(prefix))
      .map((row) => ({ ...row, dimensions: shown(row.dimensions.slice(prefix.length)) })),
    (row) => row.dimensions,
  ).sort(
    (left, right) =>
      metric(right.metrics, 'sessions') - metric(left.metrics, 'sessions') ||
      (left.dimensions < right.dimensions ? -1 : 1),
  );
  return {
    kind: 'ready' as const,
    rows: sorted.slice(0, config.breakdown_rows).map((row): Row => ({
      key: row.dimensions,
      label: windowLabel(row.dimensions, composite),
      visitors: metric(row.metrics, 'totalUsers'),
      visits: metric(row.metrics, 'sessions'),
      views: metric(row.metrics, 'screenPageViews'),
      engagement_rate: rate(
        metric(row.metrics, 'engagedSessions'),
        metric(row.metrics, 'sessions'),
      ),
    })),
    total_rows: sorted.length,
    capped: false,
  };
}

export async function importedWindows(
  db: Database,
  scope: Scope,
  datasets: readonly string[],
): Promise<Set<string>> {
  const found = await db
    .selectFrom('integration_import_artifacts as artifact')
    .innerJoin('integration_sync_runs as run', (join) =>
      join
        .onRef('run.id', '=', 'artifact.sync_run_id')
        .onRef('run.workspace_id', '=', 'artifact.workspace_id'),
    )
    .select('artifact.dataset')
    .distinct()
    .where('run.workspace_id', '=', scope.workspaceId)
    .where('run.project_id', '=', scope.projectId)
    .where('run.status', '=', 'succeeded')
    .where('run.window_end', '=', sql<Date>`${scope.end}::date`)
    .where('artifact.dataset', 'in', datasets)
    .execute();
  return new Set(found.map((row) => row.dataset));
}

export async function importState(db: Database, scope: Scope, datasets: readonly string[]) {
  const state = await db
    .selectFrom('integration_metric_rows as row')
    .innerJoin('integration_import_artifacts as artifact', (join) =>
      join
        .onRef('artifact.id', '=', 'row.source_artifact_id')
        .onRef('artifact.workspace_id', '=', 'row.workspace_id'),
    )
    .select([
      sql<boolean>`coalesce(bool_or(artifact.extract_metadata->>'capped' = 'true'), false)`.as(
        'capped',
      ),
      sql<Date | null>`max(artifact.fetched_at)`.as('synced_at'),
    ])
    .where('row.workspace_id', '=', scope.workspaceId)
    .where('row.project_id', '=', scope.projectId)
    .where('row.dataset', 'in', datasets)
    .where('row.date', '>=', sql<Date>`${scope.start}::date`)
    .where('row.date', '<=', sql<Date>`${scope.end}::date`)
    .where(selectedPartition(scope, 'row'))
    .executeTakeFirstOrThrow();
  return { capped: state.capped, syncedAt: state.synced_at };
}
