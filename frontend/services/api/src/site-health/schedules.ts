import type { Selectable } from 'kysely';
import { randomUUID } from 'node:crypto';
import {
  crawlScheduleCadenceSchema,
  crawlScheduleOutcomeSchema,
  type CrawlSchedule,
  type CrawlScheduleCadence,
} from '@citeladder/contracts/site-health';
import type { CrawlScheduleUpdateRequest } from '@citeladder/contracts/site-health-requests';
import { nextCadenceOccurrence } from '../calendar-days.ts';
import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import type { CrawlSchedules } from '../generated/db-schema.ts';

export type CrawlScheduleRow = Selectable<CrawlSchedules>;

export function nextOccurrence(cadence: CrawlScheduleCadence, anchor: Date, after: Date) {
  return nextCadenceOccurrence(policy.crawl_schedules.cadences[cadence], anchor, after);
}

const iso = (value: Date | null) => value?.toISOString() ?? null;

function scheduleProjection(projectId: string, row: CrawlScheduleRow | undefined): CrawlSchedule {
  return {
    project_id: projectId,
    enabled: row?.enabled ?? false,
    cadence: crawlScheduleCadenceSchema.parse(row?.cadence ?? 'weekly'),
    next_run_at: iso(row?.next_run_at ?? null),
    last_run_at: iso(row?.last_run_at ?? null),
    last_outcome: row?.last_outcome ? crawlScheduleOutcomeSchema.parse(row.last_outcome) : null,
    last_crawl_id: row?.last_crawl_id ?? null,
  };
}

function scheduleRow(db: Database, workspaceId: string, projectId: string) {
  return db
    .selectFrom('crawl_schedules')
    .selectAll()
    .where('workspace_id', '=', workspaceId)
    .where('project_id', '=', projectId);
}

export async function readSchedule(db: Database, workspaceId: string, projectId: string) {
  return scheduleProjection(
    projectId,
    await scheduleRow(db, workspaceId, projectId).executeTakeFirst(),
  );
}

function scheduleChange(current: CrawlScheduleRow, request: CrawlScheduleUpdateRequest, at: Date) {
  const { cadence } = request;
  if (!request.enabled) return { cadence, enabled: false, next_run_at: null, last_outcome: null };
  if (current.enabled && current.cadence === cadence) return { cadence };
  return {
    cadence,
    enabled: true,
    next_run_at: nextOccurrence(cadence, at, at),
    last_outcome: null,
    failure_count: 0,
    last_error: '',
    last_failure_at: null,
  };
}

export async function updateSchedule(
  db: Database,
  workspaceId: string,
  projectId: string,
  request: CrawlScheduleUpdateRequest,
  at = new Date(),
) {
  await db
    .insertInto('crawl_schedules')
    .values({
      id: randomUUID(),
      workspace_id: workspaceId,
      project_id: projectId,
      enabled: false,
      cadence: request.cadence,
      failure_count: 0,
      last_error: '',
      created_at: at,
      updated_at: at,
    })
    .onConflict((conflict) => conflict.columns(['workspace_id', 'project_id']).doNothing())
    .execute();
  const current = await scheduleRow(db, workspaceId, projectId)
    .forUpdate()
    .executeTakeFirstOrThrow();
  const row = await db
    .updateTable('crawl_schedules')
    .set({ ...scheduleChange(current, request, at), updated_at: at })
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', current.id)
    .returningAll()
    .executeTakeFirstOrThrow();
  return scheduleProjection(projectId, row);
}
