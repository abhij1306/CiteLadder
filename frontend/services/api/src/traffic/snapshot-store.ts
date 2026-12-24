import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { WorkspaceScope } from '../db/workspace-scope.ts';
import { fitsIndexKey } from '../db/index-key.ts';
import { groupBy } from '../lists.ts';
import { requireProject } from '../queue/executor.ts';
import type { QueueTask } from '../queue/task-queue.ts';
import { generationStart, type LastSynced } from './last-synced.ts';
import type { Projection } from './projection.ts';
import type { TargetWindow } from './snapshot-plan.ts';

const p = policy.traffic;
const STAT_TABLES = [
  'traffic_page_stats',
  'traffic_query_stats',
  'performance_dimension_stats',
] as const;
type Owner = Readonly<{ workspaceId: string; projectId: string }>;

async function deleteStats(db: Database, owner: Owner, snapshotIds: readonly string[]) {
  if (snapshotIds.length === 0) return;
  const size = p.TRAFFIC_DELETE_BATCH_SIZE;
  await sql`set local enable_seqscan = off`.execute(db);
  for (const table of STAT_TABLES)
    for (;;) {
      const result = await sql`
        delete from ${sql.table(table)} where id in (
          select stat.id from unnest(${snapshotIds}::uuid[]) as snapshot(id)
          cross join lateral (
            select s.id, s.workspace_id, s.project_id from ${sql.table(table)} s
            where s.snapshot_id = snapshot.id offset 0
          ) stat
          where stat.workspace_id = ${owner.workspaceId} and stat.project_id = ${owner.projectId}
          limit ${size}
        )`.execute(db); // NOSONAR
      if (Number(result.numAffectedRows) < size) break;
    }
  await sql`reset enable_seqscan`.execute(db);
}

export async function deleteSnapshots(db: Database, owner: Owner, snapshotIds: readonly string[]) {
  if (snapshotIds.length === 0) return;
  await deleteStats(db, owner, snapshotIds);
  await db
    .deleteFrom('traffic_snapshots')
    .where('workspace_id', '=', owner.workspaceId)
    .where('id', 'in', snapshotIds)
    .execute();
}

type Window = Readonly<{ start: string; end: string; granularity: string }>;

export async function markStale(db: Database, owner: Owner, windows: readonly Window[]) {
  for (const window of windows)
    await db // NOSONAR
      .updateTable('traffic_snapshots')
      .set({ stale_since: new Date() })
      .where('workspace_id', '=', owner.workspaceId)
      .where('project_id', '=', owner.projectId)
      .where('window_start', '=', sql<Date>`${window.start}::date`)
      .where('window_end', '=', sql<Date>`${window.end}::date`)
      .where('granularity', '=', window.granularity)
      .where('stale_since', 'is', null)
      .execute();
}

export const WINDOW_TOO_LARGE = 'performance_window_too_large';

export async function markOversized(
  db: Database,
  owner: Owner,
  window: Readonly<{
    start: string;
    end: string;
    presets: readonly number[];
    lastSynced: LastSynced | null;
  }>,
) {
  const { start, end, presets, lastSynced } = window;
  const generation =
    lastSynced?.window[0] === start && lastSynced.window[1] === end
      ? sql<boolean>`preset_window_days is null
          and window_start = ${generationStart(lastSynced.earliest)}`
      : sql<boolean>`false`;
  await db
    .updateTable('traffic_snapshots')
    .set({
      coverage: sql`coalesce(coverage, '{}'::jsonb)
        || jsonb_build_object('oversized_window', ${JSON.stringify({ start, end })}::jsonb)`,
    })
    .where('workspace_id', '=', owner.workspaceId)
    .where('project_id', '=', owner.projectId)
    .where('window_end', '<=', sql<Date>`${end}::date`)
    .where(
      sql<boolean>`((window_start = ${start}::date and window_end = ${end}::date)
        or preset_window_days = any(${[...presets]}::integer[]) or (${generation}))`,
    )
    .execute();
}

export async function persist(
  db: Database,
  input: Readonly<{
    task: QueueTask;
    target: TargetWindow;
    projection: Projection;
    coverage: Record<string, unknown>;
    preserve: boolean;
  }>,
): Promise<string | null> {
  const { task, target, projection, coverage, preserve } = input;
  const content = {
    metrics: JSON.stringify(projection.metrics),
    dimension_counts: JSON.stringify(projection.dimension_counts),
    coverage: JSON.stringify(coverage),
    preset_window_days: target.preset,
    source_metric_row_ids: JSON.stringify(projection.source_metric_row_ids),
    source_artifact_ids: JSON.stringify(projection.source_artifact_ids),
    formula_version: p.TRAFFIC_FORMULA_VERSION,
    normalization_version: p.TRAFFIC_NORMALIZATION_VERSION,
    created_at: new Date(),
    stale_since: null,
  };
  const row = await db
    .insertInto('traffic_snapshots')
    .values({
      id: randomUUID(),
      workspace_id: task.workspace_id,
      project_id: requireProject(task),
      window_start: target.start,
      window_end: target.end,
      granularity: target.grain,
      ...content,
    })
    .onConflict((conflict) => {
      const update = conflict
        .columns(['project_id', 'window_start', 'window_end', 'granularity'])
        .doUpdateSet(content)
        .where('traffic_snapshots.workspace_id', '=', task.workspace_id);
      return preserve ? update.where('traffic_snapshots.stale_since', 'is not', null) : update;
    })
    .returning(['id', sql<boolean>`xmax = 0`.as('inserted')])
    .executeTakeFirst();
  if (!row) return null;
  const owner = { workspaceId: task.workspace_id, projectId: requireProject(task) };
  if (!row.inserted) await deleteStats(db, owner, [row.id]);
  if (target.grain === p.TRAFFIC_DEFAULT_GRANULARITY)
    await insertStats(db, { task, snapshotId: row.id, projection: indexable(projection) });
  return row.id;
}

const metric = (row: Projection['dimensions'][number], key: string) => row.metrics[key] ?? -1;

function tableRows(rows: Projection['dimensions']) {
  return [...groupBy(rows, (row) => row.dimension).values()].flatMap((group) =>
    group
      .sort(
        (a, b) =>
          metric(b, 'clicks') - metric(a, 'clicks') ||
          metric(b, 'impressions') - metric(a, 'impressions'),
      )
      .slice(0, p.PERFORMANCE_TABLE_MAX_ROWS),
  );
}

function indexable(projection: Projection): Projection {
  return {
    ...projection,
    pages: projection.pages.filter((row) => fitsIndexKey(row.canonical_url)),
    queries: projection.queries.filter((row) => fitsIndexKey(row.normalized_query)),
    dimensions: tableRows(projection.dimensions.filter((row) => fitsIndexKey(row.dimension_key))),
  };
}

async function insertStats(
  db: Database,
  {
    task,
    snapshotId,
    projection,
  }: Readonly<{ task: QueueTask; snapshotId: string; projection: Projection }>,
) {
  const projectId = requireProject(task);
  const base = () => ({
    id: randomUUID(),
    workspace_id: task.workspace_id,
    project_id: projectId,
    snapshot_id: snapshotId,
    created_at: new Date(),
  });
  const data = (
    row:
      | Projection['pages'][number]
      | Projection['queries'][number]
      | Projection['dimensions'][number],
  ) => ({
    metrics: JSON.stringify(row.metrics),
    source_metric_row_ids: JSON.stringify(row.source_metric_row_ids),
    source_artifact_ids: JSON.stringify(row.source_artifact_ids),
  });
  const size = p.TRAFFIC_METRIC_ROW_BATCH_SIZE;
  const ids = new Map<string, string>();
  for (let i = 0; i < projection.pages.length; i += size)
    for (const r of await new WorkspaceScope(task.workspace_id) // NOSONAR
      .selectFrom(db, 'site_urls')
      .select(['id', 'url_hash'])
      .where('project_id', '=', projectId)
      .where(
        'url_hash',
        'in',
        projection.pages.slice(i, i + size).map((r) => r.url_hash),
      )
      .execute())
      ids.set(r.url_hash, r.id);
  for (let i = 0; i < projection.pages.length; i += size)
    await db // NOSONAR
      .insertInto('traffic_page_stats')
      .values(
        projection.pages.slice(i, i + size).map((r) => ({
          ...base(),
          ...data(r),
          canonical_url: r.canonical_url,
          site_url_id: ids.get(r.url_hash) ?? null,
        })),
      )
      .execute();
  for (let i = 0; i < projection.queries.length; i += size)
    await db // NOSONAR
      .insertInto('traffic_query_stats')
      .values(
        projection.queries
          .slice(i, i + size)
          .map((r) => ({ ...base(), ...data(r), normalized_query: r.normalized_query })),
      )
      .execute();
  for (let i = 0; i < projection.dimensions.length; i += size)
    await db // NOSONAR
      .insertInto('performance_dimension_stats')
      .values(
        projection.dimensions.slice(i, i + size).map((r) => ({
          ...base(),
          ...data(r),
          dimension: r.dimension,
          dimension_key: r.dimension_key,
          display_value: r.display_value,
        })),
      )
      .execute();
}
