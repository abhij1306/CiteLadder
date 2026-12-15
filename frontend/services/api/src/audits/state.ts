import { randomUUID } from 'node:crypto';
import type { Database } from '../db/database.ts';
import { ApiError, notFound } from '../errors.ts';
import { enqueueAlertEvaluation } from '../alerts/triggers.ts';
import { enqueueRankChecks } from '../rank-tracking/derive.ts';
import { auditPolicy } from './config.ts';

export async function transitionAudit(
  db: Database,
  workspaceId: string,
  auditId: string,
  target: string,
  at: Date,
  message = '',
) {
  const audit = await db
    .selectFrom('audits')
    .select(['id', 'status', 'project_id', 'audit_scope', 'launch_id'])
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', auditId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!audit) throw notFound('Audit');
  const transitions: Record<string, readonly string[]> = auditPolicy.transitions;
  if (
    !transitions[audit.status] ||
    (audit.status !== target && !transitions[audit.status]!.includes(target))
  )
    throw new ApiError(409, `Invalid audit transition: ${audit.status} -> ${target}`);
  if (audit.status === target) return;
  await db
    .updateTable('audits')
    .set({ status: target, updated_at: at })
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', auditId)
    .execute();
  await auditEvent(
    db,
    { workspaceId, auditId },
    auditPolicy.constants.event_audit_status,
    message || `status -> ${target}`,
    { status: target },
    at,
  );
  if (!auditPolicy.constants.audit_terminal_statuses.includes(target)) return;
  const ended = {
    workspaceId,
    projectId: audit.project_id,
    scope: audit.audit_scope,
    launchId: audit.launch_id,
  };
  await enqueueRankChecks(db, { ...ended, auditId });
  await enqueueAlertEvaluation(
    db,
    { workspaceId, projectId: audit.project_id },
    { source_kind: 'audit', source_id: auditId, phase: 'finalized' },
  );
}
export function auditEvent(
  db: Database,
  { workspaceId, auditId }: { workspaceId: string; auditId: string },
  type: string,
  message: string,
  payload: Record<string, unknown>,
  at: Date,
) {
  return db
    .insertInto('audit_events')
    .values({
      id: randomUUID(),
      workspace_id: workspaceId,
      audit_id: auditId,
      event_type: type,
      message,
      payload: JSON.stringify(payload),
      created_at: at,
    })
    .execute();
}
