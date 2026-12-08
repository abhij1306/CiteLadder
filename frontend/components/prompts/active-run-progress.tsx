import { useQuery } from '@tanstack/react-query';

import { ProgressPanel } from '@/components/runs/progress-panel';
import { runsQueries } from '@/lib/api/runs';
import type { ActiveProjectScope } from '@/lib/project/active-project-scope';
import { useRunEvents } from '@/lib/runs/use-run-events';
import { AUDIT_STATES, pollAudits } from '@/lib/runs/status';
import { ACTIVE_RUN_PARAMS } from '@/lib/visibility/use-visibility-runs';

export function ActiveRunProgress({
  scope,
}: Readonly<{ scope: Pick<ActiveProjectScope, 'workspaceId' | 'projectId'> }>) {
  const activeQuery = useQuery({
    ...runsQueries.list(scope, ACTIVE_RUN_PARAMS),
    refetchInterval: (query) => pollAudits(query.state.data?.items.map((audit) => audit.status)),
  });
  const runId = activeQuery.data?.items[0]?.id ?? null;
  const auditQuery = useQuery({
    ...runsQueries.detail(scope.workspaceId, runId ?? ''),
    enabled: runId !== null,
    refetchInterval: (query) => pollAudits(query.state.data?.status),
  });
  const audit = runId === null ? undefined : auditQuery.data;
  const active = audit ? AUDIT_STATES[audit.status].active : false;
  useRunEvents(runId, scope.projectId, active);
  return audit && active ? <ProgressPanel audit={audit} /> : null;
}
