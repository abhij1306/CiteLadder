import { performanceRangeTaskStatusSchema } from '@citeladder/contracts/performance';
import { sql } from 'kysely';

import { policy } from '../config.ts';
import { activeJobRetrySeconds, budget, spendBudget } from '../abuse/usage.ts';
import { subjectXactLock } from '../db/advisory-lock.ts';
import { inTransaction, type Database } from '../db/database.ts';
import { record } from '../db/json.ts';
import { WorkspaceScope } from '../db/workspace-scope.ts';
import { ApiError, notFound } from '../errors.ts';
import { partitionEpoch } from '../integrations/partitions.ts';
import { enqueueTask, taskKey } from '../queue/enqueue.ts';
import { scalarText } from '../text-order.ts';
import { WINDOW_TOO_LARGE } from './snapshot-store.ts';
import { clampedCustomWindow, exactSnapshot } from './performance.ts';

type Scope = Readonly<{ workspaceId: string; projectId: string }>;

const KIND = 'performance_range_projection';
const { statuses } = policy.task_queue;
const retryable = new Set<string>([statuses.failed, statuses.cancelled]);

export function performanceRangeTask(task: {
  id: string;
  status: string;
  error_code: string;
  payload: unknown;
}) {
  const payload = record(task.payload);
  return {
    task_id: task.id,
    status: performanceRangeTaskStatusSchema.parse(task.status),
    failure_reason: task.error_code === WINDOW_TOO_LARGE ? ('too_large' as const) : null,
    window_start: scalarText(payload.window_start ?? ''),
    window_end: scalarText(payload.window_end ?? ''),
  };
}

async function admit(db: Database, scope: Scope) {
  const active = await new WorkspaceScope(scope.workspaceId)
    .selectFrom(db, 'analytics_tasks')
    .select([
      sql<number>`count(*)::integer`.as('workspace'),
      sql<number>`(count(*) filter (where project_id = ${scope.projectId}::uuid))::integer`.as(
        'project',
      ),
    ])
    .where('task_kind', '=', KIND)
    .where('status', 'in', policy.task_queue.active)
    .executeTakeFirstOrThrow();
  if (
    active.project > policy.traffic.PERFORMANCE_RANGE_ACTIVE_PER_PROJECT ||
    active.workspace > policy.traffic.PERFORMANCE_RANGE_ACTIVE_PER_WORKSPACE
  )
    throw new ApiError(
      429,
      'Too many Performance date ranges are being built. Retry after some of them finish.',
      { headers: { 'Retry-After': String(activeJobRetrySeconds()) } },
    );
  await spendBudget(db, budget('performance_range', process.env), scope.workspaceId);
}

export async function requestPerformanceRange(
  db: Database,
  scope: Scope,
  range: Readonly<{ from: string; to: string }>,
) {
  const { window, latest, bound } = await clampedCustomWindow(db, scope, range.from, range.to);
  if (!window) throw new ApiError(422, "'from' and 'to' must be supplied together");
  const [from, to] = window;
  if (from > bound)
    throw new ApiError(
      422,
      latest === null
        ? "'from' must not be in the future"
        : `'from' is after the latest imported date (${latest})`,
    );
  const tasks = () =>
    new WorkspaceScope(scope.workspaceId)
      .selectFrom(db, 'analytics_tasks')
      .select(['id', 'status', 'error_code', 'payload'])
      .where('project_id', '=', scope.projectId)
      .where('task_kind', '=', KIND);
  const previous = await tasks()
    .where(sql<boolean>`payload->>'window_start' = ${from} and payload->>'window_end' = ${to}`)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .executeTakeFirst();
  const fresh = async () => {
    for (const grain of policy.traffic.TRAFFIC_SNAPSHOT_GRANULARITIES)
      if (!(await exactSnapshot(db, scope, window, grain))) return false; // NOSONAR
    return true;
  };
  const outdated = previous?.status === statuses.succeeded && !(await fresh());
  const epoch = await partitionEpoch(db, scope, policy.traffic.TRAFFIC_CONSUMED_DATASETS);
  const source = `${epoch}:${policy.traffic.TRAFFIC_PROJECTION_MAX_BYTES}`;
  const stillTooLarge =
    previous?.error_code === WINDOW_TOO_LARGE && record(previous.payload).source === source;
  if (previous && !outdated && (stillTooLarge || !retryable.has(previous.status)))
    return performanceRangeTask(previous);
  const keyParts = previous
    ? [scope.projectId, from, to, 'after', previous.id]
    : [scope.projectId, from, to];
  await inTransaction(db, async (trx) => {
    await subjectXactLock(trx, `performance_range:${scope.workspaceId}`);
    const queued = await enqueueTask(trx, {
      workspaceId: scope.workspaceId,
      projectId: scope.projectId,
      kind: KIND,
      payload: { window_start: from, window_end: to, source },
      keyParts,
    });
    if (queued) await admit(trx, scope);
  });
  const row = await tasks()
    .where('idempotency_key', '=', taskKey(KIND, keyParts))
    .executeTakeFirst();
  if (!row) throw notFound('Performance range task');
  return performanceRangeTask(row);
}
