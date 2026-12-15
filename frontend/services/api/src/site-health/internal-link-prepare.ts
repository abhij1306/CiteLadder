import { policy } from '../config.ts';
import { enqueueTask } from '../queue/enqueue.ts';
import { payloadString, taskProject, type Executor } from '../queue/executor.ts';
import { computeOffThread } from '../workers/compute-thread.ts';
import { planLinks, type LinkPlanInput } from './internal-link-candidates.ts';
import { loadLinkPages } from './internal-link-pages.ts';
import { holdsLease } from './internal-link-publish.ts';
import { endLinkRun, freezeLinkPlan } from './internal-link-runs.ts';

const limits = policy.internal_links;
const THREAD_GRACE_MS = 10_000;

function plan(input: LinkPlanInput) {
  if (input.pages.length < limits.off_thread_min_pages) return planLinks(input);
  return computeOffThread<ReturnType<typeof planLinks>>(
    new URL('./internal-link-thread.ts', import.meta.url),
    input,
    {
      memoryMb: limits.compute_memory_mb,
      signal: AbortSignal.timeout(input.budgetMs + THREAD_GRACE_MS),
    },
  );
}

export const prepareInternalLinks: Executor = async (task, { db, checkCancelled }) => {
  const projectId = await taskProject(db, task);
  const runId = payloadString(task, 'run_id');
  if (!runId) throw new Error('Internal link preparation missing run');
  const run = await db
    .selectFrom('site_internal_link_runs')
    .select(['crawl_id', 'state'])
    .where('id', '=', runId)
    .where('workspace_id', '=', task.workspace_id)
    .where('project_id', '=', projectId)
    .executeTakeFirst();
  if (run?.state !== 'queued') return;
  const scope = { workspaceId: task.workspace_id, projectId };
  const { pages, context, omittedPages, selection } = await loadLinkPages(db, scope, run.crawl_id);
  if (pages.length < 2) {
    await db.transaction().execute(async (trx) => {
      if (await holdsLease(trx, task)) await endLinkRun(trx, task, 'too_few_pages');
    });
    return;
  }
  await checkCancelled('internal link candidates');
  const { candidates, requests, unscored_sources } = await plan({
    pages,
    context,
    budgetMs: limits.candidate_budget_seconds * 1000,
  });
  await db.transaction().execute(async (trx) => {
    if (!(await holdsLease(trx, task))) return;
    const frozen = await freezeLinkPlan(trx, task, {
      pages,
      candidates,
      requests,
      page_count: pages.length,
      omitted_pages: omittedPages,
      unscored_sources,
      selection: { ...selection, unscored_sources },
      policy: limits,
    });
    if (!frozen) return;
    await enqueueTask(trx, {
      ...scope,
      kind: 'internal_link_judgment',
      payload: { run_id: runId },
      keyParts: [runId],
      maxAttempts: limits.task_max_attempts,
    });
  });
};
