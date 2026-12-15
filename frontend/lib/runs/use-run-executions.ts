import { useQuery, useQueryClient } from '@tanstack/react-query';
import { refreshAuditExecutions, runsQueries } from '@/lib/api/runs';
import type { Audit } from '@citeladder/contracts';
import { useOnSettle } from '@/lib/jobs/use-on-settle';
import { useProjectScope } from '@/lib/project/active-project-scope';

type RunProgress = Pick<Audit, 'status' | 'completed_count' | 'failed_count' | 'updated_at'>;

export function useRunExecutions(runId: string, audit: RunProgress | undefined) {
  const { workspaceId } = useProjectScope();
  const client = useQueryClient();
  const query = useQuery(runsQueries.executions(workspaceId, runId));
  const progress = audit
    ? `${audit.status}:${audit.completed_count}:${audit.failed_count}:${audit.updated_at}`
    : null;
  useOnSettle(progress, () => void refreshAuditExecutions(client, runId), {
    skipInitial: true,
    scope: runId,
  });
  return query;
}
