import { sql, type RawBuilder, type Selectable, type Updateable } from 'kysely';

import { databaseInterruption } from '../config/execution.ts';
import type { Database } from '../db/database.ts';
import { isTransientDatabaseError } from '../db/errors.ts';
import { firstOfOutage, jittered, widenedRetrySeconds } from '../db/interruptions.ts';
import { ApiError } from '../errors.ts';
import type { CrawlSchedules } from '../generated/db-schema.ts';
import { failureFacts, type Logger } from '../logging.ts';
import { projectLive } from '../projects/live.ts';
import { advanceTurns } from '../queue/task-queue.ts';

type ClaimTable = 'audit_schedules' | LeasedTable;
export type LeasedTable = 'crawl_schedules';
export type LeasedClaim = Awaited<ReturnType<typeof claimDueLeased>>[number];
type LeaseTarget = { ids: readonly string[]; workspaceIds: readonly string[] };
export type ClaimValues = {
  lease_owner: string;
  lease_expires_at: RawBuilder<Date>;
  updated_at: Date;
};
type PlanValues = Pick<
  Updateable<CrawlSchedules>,
  | 'lease_owner'
  | 'lease_expires_at'
  | 'updated_at'
  | 'next_run_at'
  | 'last_run_at'
  | 'last_outcome'
  | 'failure_count'
  | 'last_error'
  | 'last_failure_at'
  | 'enabled'
>;
export type LeaseValues = ClaimValues | PlanValues;
export type LeaseWriter<Values> = (
  trx: Database,
  target: LeaseTarget,
  values: Values,
) => Promise<unknown>;

const targetOf = (rows: readonly { id: string; workspace_id: string }[]) => ({
  ids: rows.map((row) => row.id),
  workspaceIds: [...new Set(rows.map((row) => row.workspace_id))],
});

export function claimDueLeased(
  db: Database,
  source: { table: ClaimTable; write: LeaseWriter<ClaimValues> },
  options: { owner: string; at: Date; limit: number; leaseSeconds: number },
) {
  return db.transaction().execute(async (trx) => {
    const claimable = trx
      .selectFrom(source.table)
      .where('enabled', '=', true)
      .where('next_run_at', '<=', options.at)
      .where(projectLive(`${source.table}.project_id`))
      .where((eb) =>
        eb.or([
          eb('lease_expires_at', 'is', null),
          eb('lease_expires_at', '<=', sql<Date>`clock_timestamp()`),
        ]),
      );
    const ranked = claimable
      .select([
        'id as schedule_id',
        sql<number>`row_number() over (partition by workspace_id order by next_run_at, id)`.as(
          'workspace_position',
        ),
      ])
      .as('ranked');
    const lastTurn = sql<Date | null>`(
      select turn.last_claimed_at from queue_workspace_turns turn
      where turn.queue_name = ${source.table}
        and turn.workspace_id = ${sql.ref(`${source.table}.workspace_id`)}
    )`;
    const due = await claimable
      .innerJoin(ranked, 'ranked.schedule_id', 'id')
      .select(['id', 'workspace_id', 'project_id', 'next_run_at'])
      .orderBy('ranked.workspace_position')
      .orderBy(sql`${lastTurn} asc nulls first`)
      .orderBy('next_run_at')
      .orderBy('id')
      .limit(options.limit)
      .forUpdate(source.table)
      .skipLocked()
      .execute();
    if (due.length) {
      const target = targetOf(due);
      await source.write(trx, target, {
        lease_owner: options.owner,
        lease_expires_at: sql<Date>`clock_timestamp() + ${options.leaseSeconds} * interval '1 second'`,
        updated_at: options.at,
      });
      await advanceTurns(trx, source.table, target.workspaceIds, options.at);
    }
    return due.map((row) => ({
      id: row.id,
      workspaceId: row.workspace_id,
      projectId: row.project_id,
      scheduledFor: row.next_run_at ?? options.at,
    }));
  });
}

export type LeasedPolicy = {
  activeCode: string;
  skipped: ReadonlySet<string>;
  activeRetrySeconds: number;
  failureRetrySeconds: number;
  maxConsecutiveFailures: number;
  fallbackError: string;
  event: string;
  log: Logger;
};

const SCHEDULE_INTERRUPTED = 'database_interrupted';

export type FailureStreak = {
  failure_count: number;
  last_error: string;
  last_failure_at: Date | null;
};

export function interruptedStreak(
  streak: FailureStreak,
  { at, retrySeconds }: { at: Date; retrySeconds: number },
) {
  const max = databaseInterruption.scheduleRetryMaxSeconds;
  const min = Math.min(retrySeconds, max);
  const since = streak.last_error === SCHEDULE_INTERRUPTED ? (streak.last_failure_at ?? at) : at;
  return {
    values: { last_error: SCHEDULE_INTERRUPTED, last_failure_at: since },
    retrySeconds: jittered(widenedRetrySeconds({ since, at }, { min, max }) * 1000) / 1000,
  };
}

export const interruptionOver = (streak: FailureStreak): Partial<FailureStreak> =>
  streak.last_error === SCHEDULE_INTERRUPTED ? { last_error: '', last_failure_at: null } : {};

type LeasedState = FailureStreak & { id: string };

function deferInterrupted(
  schedule: LeasedState,
  { at, error, policy }: { at: Date; error: unknown; policy: LeasedPolicy },
): PlanValues {
  const { values, retrySeconds } = interruptedStreak(schedule, {
    at,
    retrySeconds: policy.failureRetrySeconds,
  });
  const event = `scheduled_${policy.event}_deferred`;
  policy.log[firstOfOutage(event) ? 'error' : 'info'](event, {
    schedule_id: schedule.id,
    ...failureFacts(error),
  });
  return { ...values, next_run_at: new Date(at.getTime() + retrySeconds * 1000) };
}

function skippedPlan(
  schedule: LeasedState,
  { at, code, next, policy }: { at: Date; code: string; next: Date; policy: LeasedPolicy },
): PlanValues {
  const soon = new Date(at.getTime() + policy.activeRetrySeconds * 1000);
  return {
    next_run_at: code === policy.activeCode ? soon : next,
    last_outcome: code,
    ...interruptionOver(schedule),
  };
}

type Started = Readonly<Record<string, string>>;

type Leased = Pick<Selectable<CrawlSchedules>, 'id' | 'workspace_id' | 'project_id' | 'cadence'>;

export function planLeasedClaim(
  db: Database,
  input: {
    table: LeasedTable;
    write: LeaseWriter<PlanValues>;
    owner: string;
    claim: LeasedClaim;
    at: Date;
    policy: LeasedPolicy;
    next: (cadence: string) => Date;
    start: (trx: Database, schedule: Leased) => Promise<Started>;
  },
) {
  const { table, owner, claim, at, policy } = input;
  return db.transaction().execute(async (trx) => {
    const schedule = await trx
      .selectFrom(table)
      .selectAll()
      .where('workspace_id', '=', claim.workspaceId)
      .where('id', '=', claim.id)
      .where('lease_owner', '=', owner)
      .where('lease_expires_at', '>', sql<Date>`clock_timestamp()`)
      .forUpdate()
      .executeTakeFirst();
    if (!schedule) return false;
    const release = { lease_owner: null, lease_expires_at: null, updated_at: at };
    const update = (values: PlanValues) => input.write(trx, targetOf([schedule]), values);
    if (!schedule.enabled || schedule.next_run_at?.getTime() !== claim.scheduledFor.getTime()) {
      await update(release);
      return false;
    }
    const next = input.next(schedule.cadence);
    await sql`savepoint leased_schedule_planning`.execute(trx);
    let started: Started;
    try {
      started = await input.start(trx, schedule);
      await update({
        ...release,
        next_run_at: next,
        last_run_at: at,
        last_outcome: 'created',
        failure_count: 0,
        last_error: '',
        last_failure_at: null,
      });
      await sql`release savepoint leased_schedule_planning`.execute(trx);
    } catch (error) {
      await sql`rollback to savepoint leased_schedule_planning`.execute(trx);
      await sql`release savepoint leased_schedule_planning`.execute(trx);
      if (isTransientDatabaseError(error)) {
        await update({ ...release, ...deferInterrupted(schedule, { at, error, policy }) });
        return false;
      }
      const code = error instanceof ApiError ? error.code : null;
      if (code && policy.skipped.has(code)) {
        await update({ ...release, ...skippedPlan(schedule, { at, code, next, policy }) });
        policy.log.info(`scheduled_${policy.event}_skipped`, {
          schedule_id: schedule.id,
          reason: code,
        });
        return false;
      }
      const reason = (code ?? policy.fallbackError).slice(0, 64);
      const failures = schedule.failure_count + 1;
      const retrying = failures < policy.maxConsecutiveFailures;
      await update({
        ...release,
        failure_count: failures,
        last_outcome: 'failed',
        last_error: reason,
        last_failure_at: at,
        enabled: retrying,
        next_run_at: retrying ? new Date(at.getTime() + policy.failureRetrySeconds * 1000) : null,
      });
      policy.log.warning(`scheduled_${policy.event}_failed`, {
        schedule_id: schedule.id,
        error: reason,
      });
      return false;
    }
    policy.log.info(`scheduled_${policy.event}_created`, { schedule_id: schedule.id, ...started });
    return true;
  });
}

export async function runLeasedOnce(input: {
  batch: number;
  canAdmit: () => boolean;
  claim: () => Promise<readonly LeasedClaim[]>;
  plan: (claim: LeasedClaim) => Promise<boolean>;
}) {
  let created = 0;
  for (let count = 0; count < input.batch && input.canAdmit(); count++) {
    const [claim] = await input.claim(); // NOSONAR
    if (!claim) break;
    if (await input.plan(claim)) created++; // NOSONAR
  }
  return created;
}
