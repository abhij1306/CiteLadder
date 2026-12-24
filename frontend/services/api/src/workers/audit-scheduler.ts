import { randomBytes } from 'node:crypto';
import { retryAfterSeconds } from '@citeladder/contracts/retry-after';
import { sql } from 'kysely';
import type { Database } from '../db/database.ts';
import { strings } from '../db/json.ts';
import { policy } from '../config.ts';
import { settingValues, type SettingSource } from '../config/settings.ts';
import { flagCommonWords } from '../analysis/common-words.ts';
import { createAuditsInTransaction } from '../audits/creation.ts';
import { marketIds } from '../projects/markets.ts';
import { auditInput } from '../audits/inputs.ts';
import type { AuditRuntime } from '../audits/config.ts';
import { nextRunAfter } from '../audits/schedule-cadence.ts';
import { failureFacts, getLogger } from '../logging.ts';
import { isTransientDatabaseError } from '../db/errors.ts';
import { firstOfOutage } from '../db/interruptions.ts';
import { ApiError } from '../errors.ts';
import { writeAuditLease } from '../queue/audit-queue.ts';
import {
  claimDueLeased,
  interruptedStreak,
  interruptionOver,
  type FailureStreak,
  type LeasedClaim,
} from '../schedules/leased.ts';
import { launchScheduledRankAudits } from '../rank-tracking/runs.ts';

export function schedulerSettings(env: SettingSource = process.env) {
  return settingValues(policy.audit_schedules.settings, env);
}
const logger = getLogger('workers.audit_scheduler');

const retryable = (error: unknown) =>
  isTransientDatabaseError(error) || (error instanceof ApiError && error.isRetryable());

export class AuditScheduler {
  readonly db: Database;
  readonly runtime: AuditRuntime;
  readonly settings: ReturnType<typeof schedulerSettings>;
  readonly owner: string;
  readonly now: () => Date;
  constructor(
    db: Database,
    runtime: AuditRuntime,
    settings = schedulerSettings(),
    options: { owner?: string; now?: () => Date } = {},
  ) {
    this.db = db;
    this.runtime = runtime;
    this.settings = settings;
    this.owner = options.owner ?? `audit-scheduler-ts-${randomBytes(6).toString('hex')}`;
    this.now = options.now ?? (() => new Date());
  }
  claimDue(at: Date, limit = this.settings.claim_batch_size): Promise<LeasedClaim[]> {
    return claimDueLeased(
      this.db,
      { table: 'audit_schedules', write: writeAuditLease },
      {
        owner: this.owner,
        at,
        limit,
        leaseSeconds: this.settings.lease_ttl_seconds,
      },
    );
  }
  async planClaim(claim: LeasedClaim, at = this.now()) {
    const target = await this.db
      .selectFrom('audit_schedules')
      .select('project_id')
      .where('workspace_id', '=', claim.workspaceId)
      .where('id', '=', claim.id)
      .executeTakeFirst();
    if (target)
      await flagCommonWords(this.db, {
        workspaceId: claim.workspaceId,
        projectId: target.project_id,
      });
    return this.db.transaction().execute(async (trx) => {
      const schedule = await trx
        .selectFrom('audit_schedules')
        .selectAll()
        .where('workspace_id', '=', claim.workspaceId)
        .where('project_id', '=', claim.projectId)
        .where('id', '=', claim.id)
        .where('lease_owner', '=', this.owner)
        .where('lease_expires_at', '>', sql<Date>`clock_timestamp()`)
        .forUpdate()
        .executeTakeFirst();
      if (!schedule) return false;
      const release = { lease_owner: null, lease_expires_at: null, updated_at: at };
      if (!schedule.enabled || schedule.next_run_at?.getTime() !== claim.scheduledFor.getTime()) {
        await trx
          .updateTable('audit_schedules')
          .set(release)
          .where('id', '=', schedule.id)
          .where('workspace_id', '=', claim.workspaceId)
          .execute();
        return false;
      }
      await sql`savepoint schedule_planning`.execute(trx);
      try {
        const launch = {
          trigger: 'scheduled',
          scheduleId: schedule.id,
          scheduledFor: claim.scheduledFor,
        };
        if (schedule.audit_scope === policy.rank_tracking.audit_scope)
          await launchScheduledRankAudits(
            trx,
            { workspaceId: schedule.workspace_id, projectId: schedule.project_id },
            { launch, runtime: this.runtime, at },
          );
        else
          await createAuditsInTransaction(
            trx,
            schedule.workspace_id,
            auditInput.parse({
              project_id: schedule.project_id,
              prompt_set_id: schedule.prompt_set_id,
              engines: strings(schedule.engines),
              market_ids: marketIds(schedule.market_ids),
              repetitions: schedule.repetitions,
              benchmark_mode: schedule.benchmark_mode,
              audit_scope: schedule.audit_scope,
            }),
            launch,
            this.runtime,
            at,
          );
        const next = nextRunAfter(schedule, at);
        await trx
          .updateTable('audit_schedules')
          .set({
            ...release,
            last_run_at: at,
            next_run_at: next,
            enabled: next !== null,
            failure_count: 0,
            last_error: '',
            last_failure_at: null,
          })
          .where('id', '=', schedule.id)
          .where('workspace_id', '=', claim.workspaceId)
          .execute();
        await sql`release savepoint schedule_planning`.execute(trx);
        return true;
      } catch (error) {
        await sql`rollback to savepoint schedule_planning`.execute(trx);
        await sql`release savepoint schedule_planning`.execute(trx);
        if (retryable(error)) {
          await trx
            .updateTable('audit_schedules')
            .set({ lease_owner: null, updated_at: at, ...this.deferred(error, schedule, at) })
            .where('id', '=', schedule.id)
            .where('workspace_id', '=', claim.workspaceId)
            .execute();
          return false;
        }
        const failures = schedule.failure_count + 1;
        const enabled = failures < this.settings.max_consecutive_failures;
        await trx
          .updateTable('audit_schedules')
          .set({
            ...release,
            ...(enabled
              ? {
                  lease_expires_at: sql<Date>`clock_timestamp() + ${this.settings.failure_retry_seconds} * interval '1 second'`,
                }
              : {}),
            failure_count: failures,
            // The admission reason (e.g. no connected provider) is what the owner can act on.
            last_error: error instanceof ApiError ? error.code : 'audit_planning_failed',
            last_failure_at: at,
            enabled,
          })
          .where('id', '=', schedule.id)
          .where('workspace_id', '=', claim.workspaceId)
          .execute();
        logger.info('scheduled_audit_planning_failed', { schedule_id: schedule.id });
        return false;
      }
    });
  }
  private deferred(error: unknown, schedule: FailureStreak & { id: string }, at: Date) {
    const event = 'scheduled_audit_planning_deferred';
    const facts = { schedule_id: schedule.id, ...failureFacts(error) };
    const asked = this.retrySeconds(error);
    const interrupted = isTransientDatabaseError(error);
    const { values, retrySeconds } = interrupted
      ? interruptedStreak(schedule, { at, retrySeconds: asked })
      : { values: interruptionOver(schedule), retrySeconds: asked };
    logger[interrupted && firstOfOutage(event) ? 'error' : 'info'](event, facts);
    return {
      ...values,
      lease_expires_at: sql<Date>`clock_timestamp() + ${retrySeconds} * interval '1 second'`,
    };
  }
  private retrySeconds(error: unknown) {
    const header = error instanceof ApiError ? error.headers?.['retry-after'] : undefined;
    return retryAfterSeconds(header) ?? this.settings.failure_retry_seconds;
  }
  async runOnce(at = this.now(), canAdmit?: () => boolean) {
    if (canAdmit) return this.planUntilBudget(at, canAdmit);
    const claims = await this.claimDue(at);
    let created = 0;
    for (const claim of claims) if (await this.planClaim(claim, this.now())) created++;
    return created;
  }
  private async planUntilBudget(at: Date, canAdmit: () => boolean) {
    let created = 0;
    for (let count = 0; count < this.settings.claim_batch_size && canAdmit(); count++) {
      const [claim] = await this.claimDue(at, 1); // NOSONAR
      if (!claim) break;
      if (await this.planClaim(claim, this.now())) created++; // NOSONAR
    }
    return created;
  }
}
