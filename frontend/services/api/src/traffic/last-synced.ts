import { sql } from 'kysely';

import { addDays } from '../calendar-days.ts';
import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { isoDateText } from '../db/timestamps.ts';
import { WorkspaceScope } from '../db/workspace-scope.ts';
import { compareText } from '../text-order.ts';

const p = policy.traffic;

export type LastSynced = Readonly<{ earliest: string; window: readonly [string, string] }>;

export function lastSyncedStart(earliest: string, end: string): string {
  const floor = addDays(end, -(p.TRAFFIC_MAX_WINDOW_DAYS - 1));
  return compareText(earliest, floor) > 0 ? earliest : floor;
}

type Scope = Readonly<{ workspaceId: string; projectId: string }>;
type Extent = Readonly<{ start: string | null; end: string | null }>;

export async function metricExtent(db: Database, scope: Scope): Promise<Extent> {
  const row = await new WorkspaceScope(scope.workspaceId)
    .selectFrom(db, 'integration_metric_rows')
    .select([isoDateText(sql`min(date)`).as('start'), isoDateText(sql`max(date)`).as('end')])
    .where('project_id', '=', scope.projectId)
    .where('dataset', 'in', p.TRAFFIC_CONSUMED_DATASETS)
    .executeTakeFirst();
  return { start: row?.start ?? null, end: row?.end ?? null };
}

export async function persistedExtent(db: Database, scope: Scope): Promise<Extent> {
  const workspace = new WorkspaceScope(scope.workspaceId);
  const newest = workspace
    .selectFrom(db, 'traffic_snapshots')
    .select('id')
    .where('project_id', '=', scope.projectId)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1);
  const row = await workspace
    .selectFrom(db, 'traffic_snapshots')
    .select([
      sql<string | null>`coverage->>'earliest_date'`.as('start'),
      sql<string | null>`coverage->>'latest_date'`.as('end'),
    ])
    .where('id', '=', newest)
    .executeTakeFirst();
  return { start: row?.start ?? null, end: row?.end ?? null };
}

export function lastSyncedFrom(extent: Extent): LastSynced | null {
  if (!extent.start || !extent.end) return null;
  return {
    earliest: extent.start,
    window: [lastSyncedStart(extent.start, extent.end), extent.end],
  };
}

export async function lastSynced(db: Database, scope: Scope): Promise<LastSynced | null> {
  return lastSyncedFrom(await persistedExtent(db, scope));
}

export function generationStart(earliest: string) {
  return sql<Date>`greatest(${earliest}::date, window_end - ${p.TRAFFIC_MAX_WINDOW_DAYS - 1}::int)`;
}
