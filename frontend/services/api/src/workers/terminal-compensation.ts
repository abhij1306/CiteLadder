import { sql } from 'kysely';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { firstOfOutage } from '../db/interruptions.ts';
import { databaseFaultRetrySeconds, withTaskCalls } from '../queue/task-calls.ts';
import { record } from '../db/json.ts';
import { getLogger } from '../logging.ts';
import type { QueueTask, ClaimScope } from '../queue/task-queue.ts';
import { ANALYTICS_COMPENSATORS as compensators } from './analytics-kinds.ts';

function mark(db: Database, task: QueueTask, fields: Record<string, unknown>) {
  return db
    .updateTable('analytics_tasks')
    .set({ payload: JSON.stringify({ ...record(task.payload), ...fields }) })
    .where('id', '=', task.id)
    .where('workspace_id', '=', task.workspace_id)
    .where('status', '=', 'failed')
    .execute();
}

export async function compensateTerminalTasks(db: Database, scope?: ClaimScope) {
  if (scope && !scope.taskIds.length) return;
  const { terminal_compensation_batch: batch, terminal_compensation_max_failures: maxFailures } =
    policy.analytics;
  const tasks = await db
    .selectFrom('analytics_tasks')
    .selectAll()
    .where('task_kind', 'in', Object.keys(compensators))
    .where('status', '=', 'failed')
    .$if(!!scope, (q) =>
      q.where('workspace_id', '=', scope!.workspaceId).where('id', 'in', [...scope!.taskIds]),
    )
    .where(sql<boolean>`payload->>'terminal_compensated_at' is null`)
    .where(
      sql<boolean>`coalesce((payload->>'terminal_compensation_retry_at')::timestamptz, '-infinity') <= ${new Date()}::timestamptz`,
    )
    .orderBy(sql`payload->>'terminal_compensation_failed_at' asc nulls first`)
    .orderBy('completed_at')
    .limit(batch)
    .execute();
  for (const task of tasks)
    await withTaskCalls(task.id, async () => {
      // NOSONAR
      const at = new Date();
      const now = at.toISOString();
      try {
        await compensators[task.task_kind]!(db, task); // NOSONAR
        await mark(db, task, { terminal_compensated_at: now }); // NOSONAR
      } catch (error) {
        const since = task.completed_at ?? task.created_at;
        const wait = databaseFaultRetrySeconds(error, { since, at });
        const failures =
          Number(record(task.payload).terminal_compensation_failures ?? 0) +
          (wait === null ? 1 : 0);
        const abandoned = failures >= maxFailures;
        const logger = getLogger('app.workers.terminal_compensation');
        if (wait !== null && !firstOfOutage(`compensate_${task.task_kind}`))
          logger.info('terminal compensation interrupted', { task_id: task.id });
        else
          logger.exception(
            abandoned ? 'terminal compensation abandoned' : 'terminal compensation failed',
            error,
            { task_id: task.id, failures },
          );
        await /* NOSONAR */ mark(db, task, {
          terminal_compensation_failures: failures,
          terminal_compensation_failed_at: now,
          terminal_compensation_retry_at: new Date(at.getTime() + (wait ?? 0) * 1000).toISOString(),
          ...(abandoned ? { terminal_compensated_at: now } : {}),
        });
      }
    });
}
