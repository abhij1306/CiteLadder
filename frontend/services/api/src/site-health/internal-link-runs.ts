import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import {
  internalLinkAnalysisSchema,
  internalLinkAnalysisStateSchema,
  internalLinkFailureSchema,
  type InternalLinkFailure,
  type InternalLinkAnalysis,
  USABLE_CRAWL_STATUSES,
} from '@citeladder/contracts/site-health';

import { budget, spendBudget } from '../abuse/usage.ts';
import { policy } from '../config.ts';
import { inTransaction, type Database } from '../db/database.ts';
import { record } from '../db/json.ts';
import { ApiError } from '../errors.ts';
import { getLogger } from '../logging.ts';
import { statusView } from '../opportunities/action-status.ts';
import { enqueueTask } from '../queue/enqueue.ts';
import { payloadString } from '../queue/executor.ts';
import type { QueueTask } from '../queue/task-queue.ts';
import type { LinkScope } from './internal-link-pages.ts';
import { pageRerunSql } from './page-rerun.ts';
import { currentSiteCrawlQuery } from './reads/crawl.ts';
import { widen } from '../widen.ts';

const { succeeded, failed, cancelled } = policy.task_queue.statuses;
const terminalTaskStatuses = [succeeded, failed, cancelled];
const logger = getLogger('app.site_health.internal_links');

export function latestLinkCrawl(db: Database, scope: LinkScope) {
  return currentSiteCrawlQuery(db, scope.workspaceId, scope.projectId)
    .select('id')
    .executeTakeFirst();
}

async function attachActions(db: Database, scope: LinkScope, analysis: InternalLinkAnalysis) {
  if (!analysis.recommendations.length) return;
  const actions = await db
    .selectFrom('actions')
    .select(['id', 'target_url', 'effective_status as status'])
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('target_url', 'in', [
      ...new Set(analysis.recommendations.map((link) => link.source.url)),
    ])
    .where('evidence_cleared_at', 'is', null)
    .execute();
  for (const link of analysis.recommendations) {
    const action = actions.find((item) => item.target_url === link.source.url);
    link.action_id = action?.id ?? null;
    link.action_status = action ? statusView(action.status).status : null;
  }
}

export async function linkRun(db: Database, scope: LinkScope, id?: string) {
  let query = db
    .selectFrom('site_internal_link_runs')
    .select(['id', 'crawl_id', 'state', 'created_at', 'result'])
    .select(
      sql<unknown>`jsonb_build_object(
      'page_count', manifest->'page_count',
      'omitted_pages', manifest->'omitted_pages',
      'selection', manifest->'selection',
      'failure_reason', manifest->'failure_reason'
    )`.as('manifest'),
    )
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId);
  if (id) query = query.where('id', '=', id);
  const row = await query.orderBy('created_at', 'desc').executeTakeFirst();
  if (id && !row) throw new ApiError(404, 'Internal link analysis not found');
  const crawl = await latestLinkCrawl(db, scope);
  const savedRuns = await db
    .selectFrom('site_internal_link_runs')
    .select(['id', 'created_at', 'state'])
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .orderBy('created_at', 'desc')
    .limit(policy.internal_links.history_limit)
    .execute();
  const read = {
    history: savedRuns.map((run) => ({
      ...run,
      state: internalLinkAnalysisStateSchema.parse(run.state),
      created_at: run.created_at.toISOString(),
    })),
    analysis: widen<InternalLinkAnalysis | null>(null),
    crawl_id: crawl?.id ?? null,
    availability: crawl ? ('ready' as const) : ('crawl_required' as const),
  };
  if (!row) return read;
  const manifest = record(row.manifest);
  const analysis = internalLinkAnalysisSchema.parse(
    row.result ?? {
      id: row.id,
      crawl_id: row.crawl_id,
      created_at: row.created_at.toISOString(),
      state: row.state,
      page_count: manifest.page_count,
      omitted_pages: manifest.omitted_pages,
      stale: false,
      recommendations: [],
    },
  );
  analysis.stale = crawl?.id !== row.crawl_id;
  analysis.failure_reason = internalLinkFailureSchema
    .nullable()
    .parse(manifest.failure_reason ?? null);
  analysis.selection = internalLinkAnalysisSchema.shape.selection.parse(manifest.selection ?? null);
  await attachActions(db, scope, analysis);
  if (row.state === 'cancelled' || row.state === 'failed') analysis.state = row.state;
  return { ...read, analysis };
}

export async function admitLinkRun(
  db: Database,
  scope: LinkScope,
  actorId: string,
  input: { crawl_id: string; idempotency_key: string },
) {
  const id = await inTransaction(db, async (trx) => {
    await trx
      .selectFrom('projects')
      .select('id')
      .where('id', '=', scope.projectId)
      .where('workspace_id', '=', scope.workspaceId)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    const previous = await trx
      .selectFrom('site_internal_link_runs')
      .select(['id', 'crawl_id'])
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .where('idempotency_key', '=', input.idempotency_key)
      .executeTakeFirst();
    if (previous) {
      if (previous.crawl_id !== input.crawl_id)
        throw new ApiError(409, 'Request key already used for another crawl');
      return previous.id;
    }
    const active = await trx
      .selectFrom('site_internal_link_runs')
      .select('id')
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .where('state', 'in', ['queued', 'running'])
      .executeTakeFirst();
    if (active) throw new ApiError(409, 'An internal link analysis is already running');
    const settling = await trx
      .selectFrom('analytics_tasks')
      .select('id')
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .where('task_kind', 'in', ['internal_link_prepare', 'internal_link_judgment'])
      .where('status', 'not in', terminalTaskStatuses)
      .executeTakeFirst();
    if (settling) throw new ApiError(409, 'The previous internal link analysis is still stopping');
    await spendBudget(trx, budget('internal_link_analysis', process.env), scope.workspaceId);
    const crawl = await trx
      .selectFrom('site_crawls')
      .select('id')
      .where('id', '=', input.crawl_id)
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .where('status', 'in', USABLE_CRAWL_STATUSES)
      .where(pageRerunSql, '=', false)
      .executeTakeFirst();
    if (!crawl) throw new ApiError(404, 'Completed crawl not found');
    const runId = randomUUID();
    await trx
      .insertInto('site_internal_link_runs')
      .values({
        id: runId,
        workspace_id: scope.workspaceId,
        project_id: scope.projectId,
        crawl_id: crawl.id,
        actor_id: actorId,
        idempotency_key: input.idempotency_key,
        state: 'queued',
        policy_version: policy.internal_links.policy_version,
        created_at: new Date(),
        manifest: JSON.stringify({ page_count: 0, omitted_pages: 0 }),
      })
      .execute();
    await enqueueTask(trx, {
      ...scope,
      kind: 'internal_link_prepare',
      payload: { run_id: runId },
      keyParts: [runId],
      maxAttempts: policy.internal_links.task_max_attempts,
    });
    return runId;
  });
  return linkRun(db, scope, id);
}

export async function endLinkRun(db: Database, task: QueueTask, reason: InternalLinkFailure) {
  const runId = payloadString(task, 'run_id');
  if (!runId || !task.project_id) return;
  const ended = await db
    .updateTable('site_internal_link_runs')
    .set({
      state: 'failed',
      manifest: sql`manifest || jsonb_build_object('failure_reason', ${reason}::text)`,
    })
    .where('id', '=', runId)
    .where('workspace_id', '=', task.workspace_id)
    .where('project_id', '=', task.project_id)
    .where('state', 'in', ['queued', 'running'])
    .returning('id')
    .execute();
  if (ended.length)
    logger.warning('internal_link_run_failed', {
      run_id: runId,
      task_id: task.id,
      reason,
      error_code: task.error_code,
    });
}

export async function freezeLinkPlan(
  trx: Database,
  task: QueueTask,
  manifest: Record<string, unknown>,
) {
  const runId = payloadString(task, 'run_id');
  if (!runId || !task.project_id) return false;
  const run = await trx
    .selectFrom('site_internal_link_runs')
    .select('state')
    .select(sql<boolean>`jsonb_exists(manifest, 'requests')`.as('frozen'))
    .where('id', '=', runId)
    .where('workspace_id', '=', task.workspace_id)
    .where('project_id', '=', task.project_id)
    .forUpdate()
    .executeTakeFirst();
  if (run?.state !== 'queued' || run.frozen) return false;
  await trx
    .updateTable('site_internal_link_runs')
    .set({ manifest: JSON.stringify(manifest) })
    .where('id', '=', runId)
    .where('workspace_id', '=', task.workspace_id)
    .execute();
  return true;
}

export const failLinkRun = (reason: InternalLinkFailure) => (db: Database, task: QueueTask) =>
  endLinkRun(db, task, reason);

export async function cancelLinkRun(db: Database, scope: LinkScope, id: string) {
  await db
    .updateTable('site_internal_link_runs')
    .set({ state: 'cancelled' })
    .where('id', '=', id)
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('state', 'in', ['queued', 'running'])
    .execute();
  return linkRun(db, scope, id);
}
