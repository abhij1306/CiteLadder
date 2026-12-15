import { sql } from 'kysely';
import { policy, type ServiceConfig } from '../config.ts';
import { loadWorkerSettings } from '../config/analytics.ts';
import type { Database } from '../db/database.ts';
import { createJevClient, jevSettings } from '../models/jev.ts';
import { AnalyticsWorker } from '../workers/analytics-worker.ts';
import type { Executor } from '../queue/executor.ts';
import { internalLinkJudge } from './internal-link-judgments.ts';
import { prepareInternalLinks } from './internal-link-prepare.ts';
import { publishInternalLinks } from './internal-link-publish.ts';
import type { LinkScope } from './internal-link-pages.ts';

export async function executeLinkRun(
  db: Database,
  config: ServiceConfig,
  scope: LinkScope,
  runId: string,
) {
  const env = config.settings;
  const settings = loadWorkerSettings(env);
  const tasks = (kind: string) =>
    db
      .selectFrom('analytics_tasks')
      .select('id')
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .where('task_kind', '=', kind)
      .where(sql<string>`payload ->> 'run_id'`, '=', runId)
      .execute();
  const run = async (kind: string, executor: Executor) => {
    const rows = await tasks(kind);
    const worker = new AnalyticsWorker(db, settings, {
      taskScope: { workspaceId: scope.workspaceId, taskIds: rows.map((row) => row.id) },
      executors: { [kind]: executor },
    });
    await worker.runUntilIdle(rows.length);
  };
  await run('internal_link_prepare', prepareInternalLinks);
  await run(
    'internal_link_judgment',
    internalLinkJudge(() => createJevClient(jevSettings(env)), {
      ...policy.internal_links,
      job_deadline_seconds: policy.internal_links.interactive_deadline_seconds,
    }),
  );
  await run('internal_link_publish', publishInternalLinks);
}
