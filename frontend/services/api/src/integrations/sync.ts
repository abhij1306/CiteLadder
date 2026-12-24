import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';

import { inTransaction, type Database } from '../db/database.ts';
import { ApiError, notFound } from '../errors.ts';
import { codes, integrationPolicy, integrationSettings } from './config.ts';
import { policy } from '../config.ts';
import { budget, spendBudget } from '../abuse/usage.ts';
import { isoDateText } from '../db/timestamps.ts';
import { addDays, DAY_MS, reportingDay } from '../calendar-days.ts';
import { projectLive } from '../projects/live.ts';
import { selectedPartition } from './partitions.ts';

const settings = integrationSettings();

function isoDay(value: Date | string): string {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
}

function isoTimestamp(value: Date | string): string;
function isoTimestamp(value: Date | string | null): string | null;
function isoTimestamp(value: Date | string | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

function day(value: string): number {
  return Date.parse(`${value}T00:00:00Z`);
}

type RetiredRuns = Readonly<{ workspaceId: string; mappingIds: readonly string[]; at: Date }>;

export async function cancelRetiredRuns(trx: Database, retired: RetiredRuns): Promise<void> {
  if (!retired.mappingIds.length) return;
  await trx
    .updateTable('integration_sync_runs')
    .set({ status: 'cancelled', completed_at: retired.at, updated_at: retired.at })
    .where('workspace_id', '=', retired.workspaceId)
    .where('id', 'in', (eb) =>
      eb
        .selectFrom('integration_sync_runs')
        .select('id')
        .where('workspace_id', '=', retired.workspaceId)
        .where('mapping_id', 'in', retired.mappingIds)
        .where('status', 'in', ['queued', 'retry_wait'])
        .forUpdate()
        .skipLocked(),
    )
    .execute();
}

type PropertyZone = { provider: string; reporting_timezone: string | null };

export function propertyYesterday(property: PropertyZone, now = new Date()): string {
  const zones: Record<string, string> = integrationPolicy.reporting_time_zones;
  const timeZone = property.reporting_timezone ?? zones[property.provider] ?? 'UTC';
  return addDays(reportingDay(now, timeZone), -1);
}

function windowFor(
  start: string | undefined,
  end: string | undefined,
  yesterday: string,
): [string, string] {
  if ((start === undefined) !== (end === undefined)) {
    throw new ApiError(422, 'The requested sync window is invalid', {
      code: 'sync_window_invalid',
    });
  }
  if (start === undefined || end === undefined) {
    return [addDays(yesterday, -(settings.sync_default_window_days - 1)), yesterday];
  }
  const finished = end > yesterday ? yesterday : end;
  if (!Number.isFinite(day(start)) || !Number.isFinite(day(end)) || start > finished) {
    throw new ApiError(422, 'The requested sync window is invalid', {
      code: 'sync_window_invalid',
    });
  }
  const boundedStart =
    day(finished) - day(start) >= settings.sync_backfill_max_days * 86_400_000
      ? addDays(finished, -(settings.sync_backfill_max_days - 1))
      : start;
  return [boundedStart, finished];
}

export function enqueueSyncRun(db: Database, input: SyncInput) {
  return inTransaction(db, async (trx) => {
    const workspace = await trx
      .selectFrom('workspaces')
      .select('id')
      .where('id', '=', input.workspaceId)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!workspace) throw notFound('Workspace');
    const target = await resolveSyncTarget(trx, input);
    const [windowStart, windowEnd] = await syncWindow(trx, input, target);
    const kind = input.syncKind ?? 'on_demand';
    if (input.windowStart === undefined && kind !== codes.SYNC_KIND_BACKFILL)
      await refuseWhilePropertySyncs(trx, input.workspaceId, target.id);
    const volume = QUEUED_VOLUME[kind];
    if (volume) await admitEvidenceVolume(trx, input.workspaceId, volume);
    if (kind === 'on_demand')
      await admitOnDemandSync(trx, input.workspaceId, target.id, windowStart, windowEnd);
    const prior = await previousSequence(trx, input, target);
    const sequence = (prior?.resync_seq ?? -1) + 1;
    const id = randomUUID();
    const now = new Date();
    const key = `sync:${input.connectionId}:${target.id}:${kind}:${windowStart}:${windowEnd}:${sequence}`;
    try {
      await trx
        .insertInto('integration_sync_runs')
        .values({
          id,
          workspace_id: input.workspaceId,
          connection_id: input.connectionId,
          mapping_id: target.id,
          property_ref: target.property_ref,
          project_id: target.project_id,
          sync_kind: kind,
          window_start: new Date(`${windowStart}T00:00:00Z`),
          window_end: new Date(`${windowEnd}T00:00:00Z`),
          resync_seq: sequence,
          idempotency_key: key,
          status: 'queued',
          priority: 0,
          randomized_position: 0,
          available_at: now,
          attempt_count: 0,
          max_attempts: settings.sync_max_attempts,
          lease_owner: null,
          lease_expires_at: null,
          heartbeat_at: null,
          error_code: '',
          error_detail: '',
          created_at: now,
          updated_at: now,
          completed_at: null,
        })
        .execute();
    } catch (error) {
      if (String(error).includes('ix_integration_sync_runs_active_window')) {
        throw new ApiError(409, 'A sync window is already active for this connection', {
          code: 'sync_active_window_conflict',
          details: { enqueued_connection_ids: [] },
        });
      }
      throw error;
    }
    return { sync_run_id: id, connection_id: input.connectionId, status: 'queued' };
  });
}

export const ACTIVE_SYNC = ['queued', 'leased', 'running', 'retry_wait'] as const;

export async function activePropertySync(db: Database, workspaceId: string, mappingId: string) {
  const run = await db
    .selectFrom('integration_sync_runs')
    .select(['id', 'connection_id', 'status'])
    .where('workspace_id', '=', workspaceId)
    .where('mapping_id', '=', mappingId)
    .where('sync_kind', '!=', codes.SYNC_KIND_BACKFILL)
    .where('status', 'in', ACTIVE_SYNC)
    .executeTakeFirst();
  return run && { sync_run_id: run.id, connection_id: run.connection_id, status: run.status };
}

async function refuseWhilePropertySyncs(trx: Database, workspaceId: string, mappingId: string) {
  if (await activePropertySync(trx, workspaceId, mappingId))
    throw new ApiError(409, 'A sync is already running for this property', {
      code: 'sync_active_window_conflict',
      details: { enqueued_connection_ids: [] },
    });
}

async function admitOnDemandSync(
  trx: Database,
  workspaceId: string,
  mappingId: string,
  start: string,
  end: string,
) {
  const active = trx
    .selectFrom('integration_sync_runs')
    .where('workspace_id', '=', workspaceId)
    .where('status', 'in', ACTIVE_SYNC);
  const duplicate = await active
    .select('id')
    .where('mapping_id', '=', mappingId)
    .where('sync_kind', '=', 'on_demand')
    .where('window_start', '=', new Date(`${start}T00:00:00Z`))
    .where('window_end', '=', new Date(`${end}T00:00:00Z`))
    .executeTakeFirst();
  if (duplicate)
    throw new ApiError(409, 'A sync window is already active for this connection', {
      code: 'sync_active_window_conflict',
      details: { enqueued_connection_ids: [] },
    });
  const count = await active
    .select(({ fn }) => fn.countAll<string>().as('count'))
    .executeTakeFirstOrThrow();
  if (Number(count.count) >= settings.sync_on_demand_active_limit)
    throw new ApiError(429, 'Workspace sync capacity exceeded');
  await admitEvidenceVolume(trx, workspaceId, REQUESTED);
  await spendBudget(trx, budget('integration_sync', process.env), workspaceId);
}

type DailyVolume = {
  kinds: readonly string[];
  bytes: number;
  perUnfinishedRun: number;
  refusal: string;
};
const REQUESTED: DailyVolume = {
  kinds: ['on_demand', 'catch_up'],
  bytes: settings.sync_on_demand_stored_bytes_per_day,
  perUnfinishedRun: 0,
  refusal: 'This workspace has imported its daily volume of on-demand sync data',
};
const HISTORY: DailyVolume = {
  kinds: ['backfill'],
  bytes: settings.sync_backfill_stored_bytes_per_day,
  perUnfinishedRun: settings.sync_backfill_queued_bytes,
  refusal: 'This workspace has imported its daily volume of history',
};
const QUEUED_VOLUME: Partial<Record<NonNullable<SyncInput['syncKind']>, DailyVolume>> = {
  catch_up: REQUESTED,
  backfill: HISTORY,
};

async function admitEvidenceVolume(trx: Database, workspaceId: string, volume: DailyVolume) {
  const runs = trx
    .selectFrom('integration_sync_runs as run')
    .leftJoin('integration_import_artifacts as artifact', (join) =>
      join
        .onRef('artifact.sync_run_id', '=', 'run.id')
        .onRef('artifact.workspace_id', '=', 'run.workspace_id'),
    )
    .select([
      sql<boolean>`run.status = any(${[...ACTIVE_SYNC]}::text[])`.as('unfinished'),
      sql<string>`coalesce(sum(pg_column_size(artifact.payload)), 0)`.as('stored'),
    ])
    .where('run.workspace_id', '=', workspaceId)
    .where('run.sync_kind', 'in', volume.kinds)
    .where('run.created_at', '>', new Date(Date.now() - DAY_MS))
    .groupBy('run.id');
  const { taken } = await trx
    .selectFrom(runs.as('runs'))
    .select(
      sql<string>`coalesce(sum(case when unfinished then greatest(stored, ${volume.perUnfinishedRun}::bigint) else stored end), 0)`.as(
        'taken',
      ),
    )
    .executeTakeFirstOrThrow();
  if (Number(taken) + volume.perUnfinishedRun >= volume.bytes)
    throw new ApiError(429, volume.refusal);
}

async function resolveSyncTarget(trx: Database, input: SyncInput) {
  const connection = await trx
    .selectFrom('integration_connections')
    .select('id')
    .where('id', '=', input.connectionId)
    .where('workspace_id', '=', input.workspaceId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (connection === undefined) throw notFound('Integration connection');

  let mappings = trx
    .selectFrom('integration_property_mappings')
    .selectAll()
    .where('connection_id', '=', input.connectionId)
    .where('workspace_id', '=', input.workspaceId)
    .where('status', '=', 'active')
    .where(projectLive('integration_property_mappings.project_id'));
  if (input.projectId !== undefined) mappings = mappings.where('project_id', '=', input.projectId);
  if (input.mappingId !== undefined) mappings = mappings.where('id', '=', input.mappingId);
  const targets = await mappings.execute();
  if (targets.length === 0) {
    throw new ApiError(409, 'Select a property for this project before syncing', {
      code: 'sync_target_unresolved',
    });
  }
  if (targets.length > 1) {
    throw new ApiError(409, 'Name project_id: this connection serves several projects', {
      code: 'sync_target_unresolved',
    });
  }
  const target = targets[0];
  if (target === undefined) throw new Error('resolved sync target disappeared');

  return target;
}

async function syncWindow(
  trx: Database,
  input: SyncInput,
  target: Awaited<ReturnType<typeof resolveSyncTarget>>,
): Promise<[string, string]> {
  const yesterday = propertyYesterday(target);
  const window = windowFor(input.windowStart, input.windowEnd, yesterday);
  if (input.windowStart !== undefined || input.syncKind === 'backfill') return window;
  const latest = await trx
    .selectFrom('integration_sync_runs')
    .select(isoDateText(sql`max(window_end)`).as('covered'))
    .where('mapping_id', '=', target.id)
    .where('workspace_id', '=', input.workspaceId)
    .where('status', '=', 'succeeded')
    .executeTakeFirst();
  const covered = latest?.covered ?? null;
  if (covered === null) return window;
  return [await rereadStart(trx, input.workspaceId, target, covered, yesterday), yesterday];
}

export const earlierDay = (a: string, b: string) => (a < b ? a : b);
const laterDay = (a: string, b: string) => (a > b ? a : b);

async function rereadStart(
  trx: Database,
  workspaceId: string,
  target: Awaited<ReturnType<typeof resolveSyncTarget>>,
  covered: string,
  yesterday: string,
): Promise<string> {
  let start = addDays(covered, 1 - settings.sync_late_data_revision_days);
  if (target.provider === 'gsc') {
    const bound = addDays(yesterday, 1 - settings.sync_search_console_finality_days);
    const unreported = (await firstUnreportedSearchConsoleDay(trx, workspaceId, target)) ?? bound;
    start = earlierDay(start, laterDay(unreported, bound));
  }
  const earliest = addDays(yesterday, -(settings.sync_backfill_max_days - 1));
  return earlierDay(laterDay(start, earliest), yesterday);
}

async function firstUnreportedSearchConsoleDay(
  trx: Database,
  workspaceId: string,
  target: { project_id: string; property_ref: string },
): Promise<string | null> {
  const latest = await trx
    .selectFrom('integration_metric_rows')
    .select(isoDateText(sql`max(date)`).as('day'))
    .where('workspace_id', '=', workspaceId)
    .where('project_id', '=', target.project_id)
    .where('property_ref', '=', target.property_ref)
    .where('dataset', '=', policy.traffic.DATASET_GSC_DAY_DAILY)
    .where(selectedPartition({ workspaceId, projectId: target.project_id }))
    .executeTakeFirst();
  return latest?.day ? addDays(latest.day, 1) : null;
}

function previousSequence(
  trx: Database,
  input: SyncInput,
  target: Awaited<ReturnType<typeof resolveSyncTarget>>,
) {
  return trx
    .selectFrom('integration_sync_runs')
    .select('resync_seq')
    .where('workspace_id', '=', input.workspaceId)
    .where((eb) =>
      eb.or([
        eb('connection_id', '=', input.connectionId),
        eb.and([
          eb('project_id', '=', target.project_id),
          eb('property_ref', '=', target.property_ref),
        ]),
      ]),
    )
    .orderBy('resync_seq', 'desc')
    .limit(1)
    .executeTakeFirst();
}

type SyncInput = {
  workspaceId: string;
  connectionId: string;
  mappingId?: string;
  projectId?: string;
  windowStart?: string;
  windowEnd?: string;
  syncKind?: 'on_demand' | 'scheduled' | 'catch_up' | 'backfill';
};

function backfillState(total: number, pending: number, failed: number): string {
  if (total === 0) return 'not_started';
  if (pending > 0) return 'importing';
  if (failed > 0) return 'partial';
  return 'complete';
}

function shownDetail(run: { error_code: string; error_detail: string }): string {
  return run.error_code === codes.ERROR_PROVIDER_API
    ? integrationPolicy.sync_failed_detail
    : run.error_detail;
}

export async function getSyncRun(
  db: Database,
  workspaceId: string,
  connectionId: string,
  syncRunId: string,
) {
  const connection = await db
    .selectFrom('integration_connections')
    .select('id')
    .where('id', '=', connectionId)
    .where('workspace_id', '=', workspaceId)
    .executeTakeFirst();
  if (connection === undefined) throw notFound('Integration connection');
  const row = await db
    .selectFrom('integration_sync_runs as runs')
    .leftJoin('integration_import_artifacts as artifacts', (join) =>
      join
        .onRef('artifacts.sync_run_id', '=', 'runs.id')
        .onRef('artifacts.workspace_id', '=', 'runs.workspace_id'),
    )
    .select([
      'runs.id',
      'runs.connection_id',
      'runs.sync_kind',
      'runs.status',
      'runs.resync_seq',
      'runs.error_code',
      'runs.error_detail',
      'runs.created_at',
      'runs.updated_at',
      'runs.completed_at',
    ])
    .select([
      sql<string>`runs.window_start::text`.as('window_start'),
      sql<string>`runs.window_end::text`.as('window_end'),
    ])
    .select((eb) =>
      eb.fn.coalesce(eb.fn.sum<number>('artifacts.row_count'), eb.val(0)).as('row_count'),
    )
    .select((eb) =>
      eb
        .exists(
          eb
            .selectFrom('analytics_tasks as tasks')
            .select('tasks.id')
            .whereRef('tasks.workspace_id', '=', 'runs.workspace_id')
            .whereRef('tasks.project_id', '=', 'runs.project_id')
            .where('tasks.task_kind', 'in', integrationPolicy.post_sync_task_kinds)
            .where('tasks.status', 'in', policy.task_queue.active)
            .where('runs.status', '=', 'succeeded'),
        )
        .as('processing'),
    )
    .where('runs.workspace_id', '=', workspaceId)
    .where('runs.connection_id', '=', connectionId)
    .where('runs.id', '=', syncRunId)
    .groupBy(['runs.id'])
    .executeTakeFirst();
  return (
    row && {
      ...row,
      window_start: isoDay(row.window_start),
      window_end: isoDay(row.window_end),
      created_at: isoTimestamp(row.created_at),
      updated_at: isoTimestamp(row.updated_at),
      completed_at: isoTimestamp(row.completed_at),
      row_count: Number(row.row_count),
      error_detail: shownDetail(row),
      processing: Boolean(row.processing),
    }
  );
}

export async function getBackfillProgress(db: Database, workspaceId: string, connectionId: string) {
  const connection = await db
    .selectFrom('integration_connections')
    .select('id')
    .where('id', '=', connectionId)
    .where('workspace_id', '=', workspaceId)
    .executeTakeFirst();
  if (connection === undefined) throw notFound('Integration connection');
  const runs = await db
    .selectFrom('integration_sync_runs')
    .select([
      'mapping_id',
      'status',
      sql<string>`window_start::text`.as('window_start'),
      sql<string>`window_end::text`.as('window_end'),
    ])
    .where('workspace_id', '=', workspaceId)
    .where('connection_id', '=', connectionId)
    .where('sync_kind', '=', 'backfill')
    .execute();
  const attempts = new Map<string, Set<string>>();
  for (const run of runs) {
    const key = `${run.mapping_id}:${isoDay(run.window_start)}:${isoDay(run.window_end)}`;
    const statusesForWindow = attempts.get(key) ?? new Set<string>();
    statusesForWindow.add(run.status);
    attempts.set(key, statusesForWindow);
  }
  const succeededKeys = new Set(
    [...attempts].flatMap(([key, statusesForWindow]) =>
      statusesForWindow.has('succeeded') ? [key] : [],
    ),
  );
  const failed = [...attempts.values()].filter(
    (statusesForWindow) =>
      !statusesForWindow.has('succeeded') &&
      [...statusesForWindow].every((status) => ['failed', 'cancelled'].includes(status)),
  ).length;
  const completed = succeededKeys.size;
  const pending = attempts.size - completed - failed;
  const windows = runs
    .filter((run) =>
      succeededKeys.has(`${run.mapping_id}:${isoDay(run.window_start)}:${isoDay(run.window_end)}`),
    )
    .map((run) => [isoDay(run.window_start), isoDay(run.window_end)] as const)
    .sort();
  let from: string | null = null;
  let through: string | null = null;
  for (const [start, end] of windows) {
    if (from === null) {
      from = start;
      through = end;
      continue;
    }
    if (start > addDays(through!, 1)) break;
    if (end > through!) through = end;
  }
  const state = backfillState(attempts.size, pending, failed);
  return {
    connection_id: connectionId,
    state,
    total_windows: attempts.size,
    completed_windows: completed,
    failed_windows: failed,
    pending_windows: pending,
    covered_from: from,
    covered_through: through,
  };
}
