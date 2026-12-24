import { AUDIT_ROW } from '../audits/audit-row.ts';
import { randomBytes } from 'node:crypto';
import { sql, type Selectable } from 'kysely';
import type { Database } from '../db/database.ts';
import type { AuditTasks } from '../generated/db-schema.ts';
import { policy } from '../config.ts';
import { auditPolicy } from '../audits/config.ts';
import { auditEvent, transitionAudit } from '../audits/state.ts';
import type { ClaimValues, LeaseWriter } from '../schedules/leased.ts';
import { AUDIT_LANE, TaskQueue, type ClaimFilter } from './task-queue.ts';
import { failureFacts, getLogger } from '../logging.ts';

const logger = getLogger('queue.audit');

export type AuditTask = Selectable<AuditTasks>;
export type ClaimedAuditTask = AuditTask & { lease_owner: string };
const table = 'audit_tasks';
const LEASE_OWNER_MAX_LENGTH = 64;
const { statuses } = policy.task_queue;

export type AuditClaimScope = { workspaceId: string; auditId: string };

function auditScope(scope: AuditClaimScope | readonly AuditClaimScope[]): ClaimFilter {
  const scopes: readonly AuditClaimScope[] = 'auditId' in scope ? [scope] : scope;
  return (column) =>
    scopes.length
      ? sql<boolean>`(${sql.join(
          scopes.map(
            ({ workspaceId, auditId }) =>
              sql`(${column('workspace_id')} = ${workspaceId} and ${column('audit_id')} = ${auditId})`,
          ),
          sql` or `,
        )})`
      : sql<boolean>`false`;
}

export const writeAuditLease: LeaseWriter<ClaimValues> = (trx, target, values) =>
  trx
    .updateTable('audit_schedules')
    .set(values)
    .where('workspace_id', 'in', target.workspaceIds)
    .where('id', 'in', target.ids)
    .execute();

export async function ownedAuditTask(db: Database, claimed: AuditTask, owner: string) {
  const audit = await db
    .selectFrom('audits')
    .select(AUDIT_ROW)
    .where('id', '=', claimed.audit_id)
    .where('workspace_id', '=', claimed.workspace_id)
    .where('project_id', '=', claimed.project_id)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!audit || auditPolicy.constants.audit_terminal_statuses.includes(audit.status)) return null;
  const task = await db
    .selectFrom(table)
    .selectAll()
    .where('id', '=', claimed.id)
    .where('audit_id', '=', audit.id)
    .where('workspace_id', '=', claimed.workspace_id)
    .where('lease_owner', '=', owner)
    .where('status', 'in', [statuses.leased, statuses.running])
    .where('lease_expires_at', '>', sql<Date>`clock_timestamp()`)
    .forUpdate()
    .executeTakeFirst();
  return task ? { audit, task } : null;
}

export function parkAuditTask(
  db: Database,
  task: AuditTask,
  status: 'capacity_wait' | 'awaiting_provider_result' | 'submission_uncertain' | 'retry_wait',
  availableAt: Date,
  at: Date,
) {
  return db
    .updateTable(table)
    .set({
      status,
      available_at: availableAt,
      lease_owner: null,
      lease_expires_at: null,
      heartbeat_at: null,
      updated_at: at,
    })
    .where('id', '=', task.id)
    .where('audit_id', '=', task.audit_id)
    .where('workspace_id', '=', task.workspace_id)
    .execute();
}

export function countProviderPoll(db: Database, task: AuditTask) {
  return db
    .updateTable(table)
    .set({ provider_poll_count: task.provider_poll_count + 1 })
    .where('id', '=', task.id)
    .where('workspace_id', '=', task.workspace_id)
    .execute();
}

export async function wakeCapacityWaiters(db: Database, taskIds: readonly string[], at: Date) {
  if (!taskIds.length) return;
  try {
    await db
      .updateTable(table)
      .set({ available_at: at })
      .where('id', 'in', taskIds)
      .where('status', '=', statuses.capacity_wait)
      .where('available_at', '>', at)
      .execute();
  } catch (error) {
    logger.warning('audit_capacity_wake_failed', { tasks: taskIds.length, ...failureFacts(error) });
  }
}

export class AuditQueue {
  readonly db: Database;
  readonly now: () => Date;
  readonly #tasks: TaskQueue<'audit_tasks'>;
  constructor(db: Database, leaseSeconds: number, now?: () => Date) {
    this.db = db;
    this.now = now ?? (() => new Date());
    this.#tasks = new TaskQueue(db, AUDIT_LANE, { leaseTtlSeconds: leaseSeconds, now });
  }
  async claim(
    owner: string,
    limit = 1,
    scope?: AuditClaimScope | readonly AuditClaimScope[],
  ): Promise<ClaimedAuditTask[]> {
    const leaseOwner = `${owner}:${randomBytes(4).toString('hex')}`;
    if (leaseOwner.length > LEASE_OWNER_MAX_LENGTH)
      throw new TypeError('Audit worker owner is too long');
    const rows = await this.#tasks.claim({
      owner: leaseOwner,
      limit,
      where: scope && auditScope(scope),
    });
    return rows.map((row) => ({ ...row, lease_owner: leaseOwner }));
  }
  nextDue(): Promise<Date | null> {
    return this.#tasks.nextDue();
  }
  markRunning(claimed: AuditTask, owner: string, startTask = true) {
    const at = this.now();
    return this.db.transaction().execute(async (trx) => {
      const locked = await ownedAuditTask(trx, claimed, owner);
      if (!locked) return null;
      if (!['queued', 'running'].includes(locked.audit.status)) return null;
      if (locked.audit.status === 'queued') {
        await transitionAudit(trx, claimed.workspace_id, claimed.audit_id, 'running', at);
        await trx
          .updateTable('audits')
          .set({ started_at: at })
          .where('id', '=', claimed.audit_id)
          .where('workspace_id', '=', claimed.workspace_id)
          .execute();
        await auditEvent(
          trx,
          { workspaceId: claimed.workspace_id, auditId: claimed.audit_id },
          auditPolicy.constants.event_audit_running,
          'audit running',
          {},
          at,
        );
      }
      const task = await trx
        .updateTable(table)
        .set({
          status: startTask ? statuses.running : statuses.leased,
          heartbeat_at: at,
          updated_at: at,
        })
        .where('id', '=', claimed.id)
        .where('workspace_id', '=', claimed.workspace_id)
        .returningAll()
        .executeTakeFirstOrThrow();
      return {
        audit: { ...locked.audit, status: 'running', started_at: locked.audit.started_at ?? at },
        task,
      };
    });
  }
  heartbeat(task: AuditTask, owner: string) {
    return this.#tasks.heartbeat(task.id, owner, task.workspace_id);
  }
  isTerminal(task: AuditTask) {
    return this.#tasks.isTerminal(task.id, task.workspace_id);
  }
}
