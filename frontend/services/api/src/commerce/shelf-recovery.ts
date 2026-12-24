import { AUDIT_ROW } from '../audits/audit-row.ts';
import type { Database } from '../db/database.ts';
import { record } from '../db/json.ts';
import { policy } from '../config.ts';
import { auditPolicy } from '../audits/config.ts';
import type { DeriveExecution } from '../audits/result-persistence.ts';
import type { MeterableShelfResolver } from './shelf.ts';
import { frozenRevisionId, frozenVersions, prepareShelfExecution } from './shelf.ts';

export async function prepareSavedShelf(
  db: Database,
  workspaceId: string,
  auditId: string,
  resolver?: MeterableShelfResolver | null,
) {
  const prepared = new Map<string, DeriveExecution>();
  const audit = await db
    .selectFrom('audits')
    .select(AUDIT_ROW)
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', auditId)
    .executeTakeFirst();
  if (
    !audit ||
    (!record(audit.configuration).commerce_measurement && !frozenRevisionId(audit.configuration)) ||
    auditPolicy.constants.audit_terminal_statuses.includes(audit.status)
  )
    return prepared;
  const open = await db
    .selectFrom('audit_tasks')
    .select('id')
    .where('workspace_id', '=', workspaceId)
    .where('audit_id', '=', auditId)
    .where('status', 'not in', policy.task_queue.terminal)
    .limit(1)
    .executeTakeFirst();
  if (open) return prepared;
  const tasks = await db
    .selectFrom('audit_tasks')
    .select([
      'id',
      'workspace_id',
      'audit_id',
      'prompt_snapshot_id',
      'status',
      'result_artifact_id',
    ])
    .where('workspace_id', '=', workspaceId)
    .where('audit_id', '=', auditId)
    .execute();
  const config = record(audit.configuration);
  const passes = await db
    .selectFrom('commerce_match_passes')
    .select(['task_id', 'artifact_id', 'parser_version', 'matcher_version'])
    .where('workspace_id', '=', workspaceId)
    .where('audit_id', '=', auditId)
    .execute();
  const { parser, matcher } = frozenVersions(
    record(config.commerce_measurement ?? config.commerce_catalog),
  );
  for (const task of tasks) {
    if (
      task.status !== 'succeeded' ||
      !task.result_artifact_id ||
      passes.some(
        (row) =>
          row.task_id === task.id &&
          row.artifact_id === task.result_artifact_id &&
          row.parser_version === parser &&
          row.matcher_version === matcher,
      )
    )
      continue;
    const artifact = await db // NOSONAR
      .selectFrom('raw_response_artifacts')
      .select('answer_text')
      .where('id', '=', task.result_artifact_id)
      .where('task_id', '=', task.id)
      .where('audit_id', '=', auditId)
      .executeTakeFirstOrThrow();
    prepared.set(task.id, await prepareShelfExecution(db, task, artifact, resolver)); // NOSONAR
  }
  return prepared;
}
