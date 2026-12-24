import { AUDIT_ROW } from './audit-row.ts';
import { sql } from 'kysely';
import { inTransaction, type Database } from '../db/database.ts';
import type { RecordScope } from '../db/workspace-scope.ts';
import { ApiError, notFound } from '../errors.ts';
import { policy } from '../config.ts';
import { failureFacts, getLogger } from '../logging.ts';
import { searchPolicy } from '../search-surfaces/dataforseo.ts';
import { surfaceKindOf } from '../providers/config.ts';
import { ownedAuditTask, type AuditTask } from '../queue/audit-queue.ts';
import { leasedStatuses } from '../queue/next-due.ts';
import { auditPolicy } from './config.ts';
import { auditEvent, transitionAudit } from './state.ts';
import { recordCancelledSubmission } from './result-persistence.ts';

const batchSize = auditPolicy.constants.audit_lease_sweep_batch_size;
const { statuses } = policy.task_queue;
type Parent = { workspaceId: string; auditId: string };
function expiredLeaseStatus(
  pending: 'submission_uncertain' | 'awaiting_provider_result' | null,
  failed: boolean,
  auditStatus: string,
) {
  if (pending) return pending;
  if (!failed) return 'retry_wait';
  return auditStatus === 'cancelled' ? 'cancelled' : 'failed';
}
export function pendingSubmission(task: AuditTask) {
  if (task.provider_task_id) return 'awaiting_provider_result';
  return task.provider_submission_ref ? 'submission_uncertain' : null;
}
export function repairOwnedCompletion(db: Database, claimed: AuditTask, owner: string, at: Date) {
  return db.transaction().execute(async (trx) => {
    const locked = await ownedAuditTask(trx, claimed, owner);
    if (!locked) return false;
    const { task, audit } = locked;
    const observation =
      surfaceKindOf(task.logical_engine) === 'search_ai'
        ? await trx
            .selectFrom('aio_observations')
            .select(['outcome', 'error_code'])
            .where('workspace_id', '=', task.workspace_id)
            .where('audit_id', '=', task.audit_id)
            .where('task_id', '=', task.id)
            .executeTakeFirst()
        : undefined;
    if (!task.result_artifact_id && !observation) return false;
    const successfulObservation =
      observation && searchPolicy.surface.successful_outcomes.includes(observation.outcome);
    let failed = Boolean(task.error_code) || Boolean(observation && !successfulObservation);
    if (task.result_artifact_id) {
      const artifact = await trx
        .selectFrom('raw_response_artifacts')
        .select(['id', 'logical_engine', 'transport_provider', 'transport_model'])
        .where('id', '=', task.result_artifact_id)
        .where('task_id', '=', task.id)
        .where('audit_id', '=', audit.id)
        .executeTakeFirstOrThrow();
      if (
        artifact.logical_engine !== task.logical_engine ||
        artifact.transport_provider !== task.transport_provider ||
        artifact.transport_model !== task.transport_model
      )
        throw new Error('Persisted execution identity mismatch');
    } else if (successfulObservation)
      throw new Error('Successful observation has no immutable artifact');
    if (successfulObservation) failed = false;
    await trx
      .updateTable('audit_tasks')
      .set({
        status: failed ? 'failed' : 'succeeded',
        completed_at: at,
        updated_at: at,
        error_code: failed ? observation?.error_code || task.error_code || 'provider_error' : '',
        error_detail: failed ? task.error_detail : '',
        lease_owner: null,
        lease_expires_at: null,
        heartbeat_at: null,
      })
      .where('workspace_id', '=', task.workspace_id)
      .where('audit_id', '=', audit.id)
      .where('id', '=', task.id)
      .execute();
    return true;
  });
}

export async function cancelAudit(
  db: Database,
  scope: RecordScope,
  auditId: string,
  at = new Date(),
) {
  const { workspaceId } = scope;
  return inTransaction(db, async (trx) => {
    const query = trx
      .selectFrom('audits')
      .select(AUDIT_ROW)
      .where('workspace_id', '=', workspaceId)
      .where('id', '=', auditId);
    const audit = await (
      scope.projectId === null ? query : query.where('project_id', '=', scope.projectId)
    )
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (!audit) throw notFound('Audit');
    if (!auditPolicy.constants.audit_active_statuses.includes(audit.status))
      throw new ApiError(409, 'Only active audits can be cancelled');
    const tasks = await trx
      .updateTable('audit_tasks')
      .set({
        status: 'cancelled',
        lease_owner: null,
        lease_expires_at: null,
        heartbeat_at: null,
        completed_at: at,
        updated_at: at,
        error_code: 'cancelled',
      })
      .where('workspace_id', '=', workspaceId)
      .where('audit_id', '=', auditId)
      .where('status', 'not in', policy.task_queue.terminal)
      .returningAll()
      .execute();
    for (const task of tasks) await recordCancelledSubmission(trx, task, at); // NOSONAR
    const answered = await trx
      .selectFrom('audit_tasks')
      .select('id')
      .where('workspace_id', '=', workspaceId)
      .where('audit_id', '=', auditId)
      .where('status', '=', 'succeeded')
      .executeTakeFirst();
    if (answered) return { auditId, finalize: true };
    await transitionAudit(trx, workspaceId, auditId, 'cancelled', at, 'audit cancelled');
    await trx
      .updateTable('audits')
      .set({ completed_at: at })
      .where('workspace_id', '=', workspaceId)
      .where('id', '=', auditId)
      .execute();
    await auditEvent(
      trx,
      { workspaceId, auditId },
      auditPolicy.constants.event_audit_cancelled,
      'audit cancelled',
      { status: 'cancelled' },
      at,
    );
    return { auditId, finalize: false };
  });
}

export class AuditMaintenance {
  readonly db: Database;
  readonly finalize: (workspaceId: string, auditId: string) => Promise<unknown>;
  constructor(db: Database, finalize: (workspaceId: string, auditId: string) => Promise<unknown>) {
    this.db = db;
    this.finalize = finalize;
  }
  async #reclaim(at: Date, canAdmit: () => boolean) {
    const parents = new Map<string, Parent>();
    const expired = await this.db
      .selectFrom('audit_tasks')
      .select(['id', 'workspace_id', 'audit_id', 'project_id'])
      .where('status', 'in', leasedStatuses)
      .where('lease_expires_at', '<=', sql<Date>`clock_timestamp()`)
      .orderBy('lease_expires_at')
      .orderBy('id')
      .limit(batchSize)
      .execute();
    let reclaimed = 0;
    for (const candidate of expired) {
      if (!canAdmit()) break;
      const terminal = await /* NOSONAR */ this.db.transaction().execute(async (trx) => {
        const audit = await trx
          .selectFrom('audits')
          .select(AUDIT_ROW)
          .where('workspace_id', '=', candidate.workspace_id)
          .where('id', '=', candidate.audit_id)
          .where('project_id', '=', candidate.project_id)
          .forNoKeyUpdate()
          .skipLocked()
          .executeTakeFirst();
        if (!audit) return null;
        const task = await trx
          .selectFrom('audit_tasks')
          .selectAll()
          .where('workspace_id', '=', candidate.workspace_id)
          .where('id', '=', candidate.id)
          .where('audit_id', '=', audit.id)
          .where('status', 'in', leasedStatuses)
          .where('lease_expires_at', '<=', sql<Date>`clock_timestamp()`)
          .forUpdate()
          .skipLocked()
          .executeTakeFirst();
        if (!task) return null;
        const parentTerminal = auditPolicy.constants.audit_terminal_statuses.includes(audit.status);
        const pending = parentTerminal ? null : pendingSubmission(task);
        const attempts = task.attempt_count + (pending || parentTerminal ? 0 : 1);
        const failed = !pending && (parentTerminal || attempts >= task.max_attempts);
        await trx
          .updateTable('audit_tasks')
          .set({
            status: expiredLeaseStatus(pending, failed, audit.status),
            attempt_count: attempts,
            provider_poll_count: task.provider_poll_count + (pending ? 1 : 0),
            available_at: at,
            lease_owner: null,
            lease_expires_at: null,
            heartbeat_at: null,
            updated_at: at,
            ...(failed
              ? {
                  completed_at: at,
                  error_code:
                    task.error_code ||
                    (audit.status === 'cancelled'
                      ? 'cancelled'
                      : policy.task_queue.max_attempts_error),
                  error_detail: task.error_detail || 'lease expired after max attempts exhausted',
                }
              : {}),
          })
          .where('workspace_id', '=', task.workspace_id)
          .where('audit_id', '=', audit.id)
          .where('id', '=', task.id)
          .execute();
        return failed;
      });
      if (terminal === null) continue;
      reclaimed++;
      if (terminal)
        parents.set(candidate.audit_id, {
          workspaceId: candidate.workspace_id,
          auditId: candidate.audit_id,
        });
    }
    return { reclaimed, parents };
  }
  async recoverLeases(at = new Date(), canAdmit = () => true) {
    if (!canAdmit()) return 0;
    const { reclaimed, parents } = await this.#reclaim(at, canAdmit);
    await this.finalizeParents(parents.values(), canAdmit);
    return reclaimed;
  }
  async purgeCapacityLeases(at = new Date()) {
    const cutoff = new Date(
      at.getTime() - auditPolicy.constants.capacity_lease_retention_seconds * 1000,
    );
    const purged = await this.db
      .deleteFrom('provider_capacity_leases')
      .where('id', 'in', (eb) =>
        eb
          .selectFrom('provider_capacity_leases')
          .select('id')
          .where('expires_at', '<', cutoff)
          .orderBy('expires_at')
          .limit(batchSize),
      )
      .executeTakeFirst();
    return Number(purged.numDeletedRows);
  }
  async runOnce(at = new Date(), canAdmit = () => true) {
    if (!canAdmit()) return 0;
    const { reclaimed, parents } = await this.#reclaim(at, canAdmit);
    if (canAdmit()) await this.purgeCapacityLeases(at);
    // A separate sweeper may have failed the final BYOK task without owning audit finalization.
    const ready = await this.db
      .selectFrom('audits as a')
      .select(['a.id', 'a.workspace_id'])
      .where('a.status', 'in', ['queued', 'running', 'analyzing'])
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('audit_tasks as t')
            .select('t.id')
            .whereRef('t.audit_id', '=', 'a.id')
            .whereRef('t.workspace_id', '=', 'a.workspace_id'),
        ),
      )
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('audit_tasks as t')
              .select('t.id')
              .whereRef('t.audit_id', '=', 'a.id')
              .whereRef('t.workspace_id', '=', 'a.workspace_id')
              .where('t.status', 'not in', policy.task_queue.terminal),
          ),
        ),
      )
      .orderBy('a.updated_at')
      .limit(batchSize)
      .execute();
    for (const audit of ready)
      parents.set(audit.id, { workspaceId: audit.workspace_id, auditId: audit.id });
    const inspectionOwing = await this.db
      .selectFrom('audits as a')
      .select(['a.id', 'a.workspace_id'])
      .where('a.status', 'in', ['completed', 'partially_completed'])
      .where((eb) =>
        eb.not(
          eb.exists(
            eb
              .selectFrom('analytics_tasks as t')
              .select('t.id')
              .where(
                sql<boolean>`t.idempotency_key = 'analytics:source_page_inspection:' || a.project_id::text || ':' || a.id::text`,
              ),
          ),
        ),
      )
      .orderBy('a.completed_at')
      .limit(batchSize)
      .execute();
    for (const audit of inspectionOwing)
      parents.set(audit.id, { workspaceId: audit.workspace_id, auditId: audit.id });
    await this.finalizeParents(parents.values(), canAdmit);
    return reclaimed;
  }

  private async finalizeParents(parents: Iterable<Parent>, canAdmit: () => boolean) {
    for (const parent of parents) {
      if (!canAdmit()) break;
      try {
        await this.finalize(parent.workspaceId, parent.auditId); // NOSONAR
      } catch (error) {
        getLogger('workers.audit').warning('audit_maintenance_finalize_failed', {
          audit_id: parent.auditId,
          ...failureFacts(error),
        });
      }
    }
  }
}

const waitingTasks = (task: AuditTask) => sql`
  select id, available_at from audit_tasks
  where audit_id = ${task.audit_id} and workspace_id = ${task.workspace_id} and id <> ${task.id}
    and status in (${statuses.queued}, ${statuses.retry_wait})
    and provider_submission_ref = '' and provider_task_id = ''
  order by available_at, id for update skip locked`;

export async function holdWaitingTasks(
  db: Database,
  task: AuditTask,
  until: Readonly<{ probe: Date; rest: Date }>,
) {
  const held = await sql`
    with waiting as materialized (${waitingTasks(task)}),
      probe as (select id from waiting order by available_at, id limit 1)
    update audit_tasks t
    set available_at = greatest(t.available_at,
      case when w.id = p.id then ${until.probe}::timestamptz else ${until.rest}::timestamptz end)
    from waiting w cross join probe p where t.id = w.id and t.workspace_id = ${task.workspace_id}`.execute(
    db,
  );
  return Number(held.numAffectedRows) > 0;
}
