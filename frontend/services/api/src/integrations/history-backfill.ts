import { sql } from 'kysely';

import { addDays, DAY_MS } from '../calendar-days.ts';
import type { Database } from '../db/database.ts';
import { isoDateText } from '../db/timestamps.ts';
import { isTransientDatabaseError } from '../db/errors.ts';
import { ApiError } from '../errors.ts';
import { getLogger } from '../logging.ts';
import { projectLive } from '../projects/live.ts';
import { widen } from '../widen.ts';
import { integrationPolicy, integrationSettings } from './config.ts';
import { ACTIVE_SYNC, earlierDay, enqueueSyncRun, propertyYesterday } from './sync.ts';

const logger = getLogger('api.integrations');
const settings = integrationSettings();

const laterSyncCovers = (error: unknown) =>
  error instanceof ApiError &&
  (error.code === 'sync_active_window_conflict' || error.status === 429);

const snapshotProviders = new Set<string>(integrationPolicy.snapshot_providers);
const providerDays = new Map(Object.entries(integrationPolicy.history_provider_max_days));

/** How far back a provider's history is imported: as far as it keeps. */
const historyDays = (provider: string) =>
  providerDays.get(provider) ?? settings.sync_backfill_max_days;

export async function enqueueHistoryBackfill(db: Database, input: BackfillInput): Promise<void> {
  if (snapshotProviders.has(input.provider)) {
    await enqueueSyncRun(db, { ...input, syncKind: 'catch_up' }).catch((error: unknown) => {
      if (!laterSyncCovers(error)) throw error;
    });
    return;
  }
  const windows = missingWindows(await importWindows(db, input), {
    yesterday: await yesterdayOf(db, input),
    days: historyDays(input.provider),
    retry: (window) => window.triesToday < settings.sync_backfill_window_tries_per_day,
  });
  for (const window of windows) if ((await enqueueWindow(db, input, window)) === 'full') return; // NOSONAR
}

type Reach = { yesterday: string; days: number; retry: (window: ImportWindow) => boolean };

async function enqueueWindow(
  db: Database,
  { workspaceId, connectionId, mappingId, projectId }: BackfillInput,
  [windowStart, windowEnd]: [string, string],
): Promise<'queued' | 'covered' | 'full'> {
  try {
    await enqueueSyncRun(db, {
      workspaceId,
      connectionId,
      mappingId,
      projectId,
      windowStart,
      windowEnd,
      syncKind: 'backfill',
    });
    return 'queued';
  } catch (error) {
    if (error instanceof ApiError && error.code === 'sync_active_window_conflict') return 'covered';
    if (error instanceof ApiError && error.status === 429) return 'full';
    throw error;
  }
}

type BackfillInput = {
  provider: string;
  workspaceId: string;
  connectionId: string;
  mappingId: string;
  projectId: string;
  propertyRef: string;
};

export async function extendGrantedHistory(
  db: Database,
  canAdmit: () => boolean,
): Promise<boolean> {
  const imported = await db
    .selectFrom('integration_property_mappings as mapping')
    .innerJoin('integration_connections as connection', (join) =>
      join
        .onRef('connection.id', '=', 'mapping.connection_id')
        .onRef('connection.workspace_id', '=', 'mapping.workspace_id'),
    )
    .innerJoin('integration_oauth_grants as grant', (join) =>
      join
        .onRef('grant.id', '=', 'connection.grant_id')
        .onRef('grant.workspace_id', '=', 'connection.workspace_id'),
    )
    .select([
      'mapping.provider',
      'mapping.reporting_timezone',
      'mapping.workspace_id as workspaceId',
      'mapping.connection_id as connectionId',
      'mapping.id as mappingId',
      'mapping.project_id as projectId',
      'mapping.property_ref as propertyRef',
    ])
    .where('mapping.status', '=', 'active')
    .where('grant.status', '=', 'connected')
    .where('mapping.provider', 'in', Object.keys(integrationPolicy.history_provider_max_days))
    .where(projectLive('mapping.project_id'))
    .execute();
  for (const { reporting_timezone, ...target } of imported) {
    if (!canAdmit()) break;
    try {
      const reach = {
        yesterday: propertyYesterday({ provider: target.provider, reporting_timezone }),
        days: historyDays(target.provider),
        retry: retryDue,
      };
      if (await extendProperty(db, target, reach)) return true; // NOSONAR
    } catch (error) {
      if (isTransientDatabaseError(error)) throw error;
      logger.exception('integration_history_extension_failed', error, {
        mapping_id: target.mappingId,
      });
    }
  }
  return false;
}

async function extendProperty(db: Database, target: BackfillInput, reach: Reach) {
  const windows = await importWindows(db, target);
  if (windows.some((window) => window.unfinished)) return false;
  const [newest] = missingWindows(windows, reach);
  return newest !== undefined && (await enqueueWindow(db, target, newest)) === 'queued';
}

const { max_attempts: maxAttempts, delay_seconds: retryDelay } = integrationPolicy.history_retry;

const retryDue = (window: ImportWindow) =>
  window.tries < maxAttempts && window.last.getTime() <= Date.now() - retryDelay * 1000;

type ImportWindow = Awaited<ReturnType<typeof importWindows>>[number];

const dayAgo = () => new Date(Date.now() - DAY_MS);

function importWindows(db: Database, input: BackfillInput) {
  return db
    .selectFrom('integration_sync_runs')
    .select([
      isoDateText(sql`window_start`).as('from'),
      isoDateText(sql`window_end`).as('through'),
      sql<boolean>`bool_and(status in ('failed', 'cancelled'))`.as('lost'),
      sql<boolean>`bool_or(status = any(${[...ACTIVE_SYNC]}::text[]))`.as('unfinished'),
      sql<number>`count(*)::int`.as('tries'),
      sql<number>`(count(*) filter (where created_at > ${dayAgo()}))::int`.as('triesToday'),
      sql<Date>`max(created_at)`.as('last'),
    ])
    .where('workspace_id', '=', input.workspaceId)
    .where('project_id', '=', input.projectId)
    .where('property_ref', '=', input.propertyRef)
    .where('sync_kind', '=', 'backfill')
    .groupBy(['window_start', 'window_end'])
    .execute();
}

async function yesterdayOf(db: Database, input: BackfillInput) {
  const mapping = await db
    .selectFrom('integration_property_mappings')
    .select(['provider', 'reporting_timezone'])
    .where('id', '=', input.mappingId)
    .where('workspace_id', '=', input.workspaceId)
    .executeTakeFirstOrThrow();
  return propertyYesterday(mapping);
}

function missingWindows(prior: ImportWindow[], { yesterday, days, retry }: Reach) {
  const missing = prior
    .filter((window) => window.lost && retry(window))
    .map(({ from, through }) => widen<[string, string]>([from, through]));
  const imported = prior.reduce((first, { from }) => earlierDay(first, from), '9999-12-31');
  const end = earlierDay(yesterday, addDays(imported, -1));
  let start = addDays(yesterday, 1 - days);
  while (start <= end) {
    const chunkEnd = earlierDay(addDays(start, settings.sync_backfill_max_days - 1), end);
    missing.push([start, chunkEnd]);
    start = addDays(chunkEnd, 1);
  }
  return missing.toSorted(([a], [b]) => (a < b ? 1 : -1));
}
