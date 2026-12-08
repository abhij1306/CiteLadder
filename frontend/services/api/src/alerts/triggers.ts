import { z } from 'zod';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { enqueueCoalesced, enqueueTask } from '../queue/enqueue.ts';
import type { ProjectScope } from '../projects/brand-profile.ts';

const { alerts } = policy;

export const evaluationSourceSchema = z.discriminatedUnion('source_kind', [
  z.object({
    source_kind: z.literal('audit'),
    source_id: z.uuid(),
    phase: z.enum(['finalized', 'perception']),
  }),
  z.object({ source_kind: z.literal('site_crawl'), source_id: z.uuid() }),
  z.object({ source_kind: z.literal('crawl_logs') }),
]);
export type EvaluationSource = z.infer<typeof evaluationSourceSchema>;

type Finalized = Exclude<EvaluationSource, { source_kind: 'crawl_logs' } | { phase: 'perception' }>;

export function enqueueAlertEvaluation(db: Database, scope: ProjectScope, source: Finalized) {
  return enqueueTask(db, {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    kind: alerts.evaluation_task_kind,
    payload: source,
    keyParts: [source.source_kind, source.source_id],
    maxAttempts: alerts.task_max_attempts,
  });
}

export function enqueuePerceptionAlertEvaluation(
  db: Database,
  scope: ProjectScope & { auditId: string },
) {
  return enqueueCoalesced(db, {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    kind: alerts.evaluation_task_kind,
    payload: { source_kind: 'audit', source_id: scope.auditId, phase: 'perception' },
    coalesceOn: ['source_id', 'phase'],
    delaySeconds: alerts.perception_settle_seconds,
    maxAttempts: alerts.task_max_attempts,
  });
}

export function enqueueCrawlLogAlertEvaluation(db: Database, scope: ProjectScope) {
  return enqueueCoalesced(db, {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    kind: alerts.evaluation_task_kind,
    payload: { source_kind: 'crawl_logs' },
    coalesceOn: ['source_kind'],
    delaySeconds: alerts.crawl_logs_settle_seconds,
    maxAttempts: alerts.task_max_attempts,
  });
}
