import {
  skipToken,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';

import { humanizeApiError } from '@/lib/api/errors';
import {
  integrationsQueries,
  refreshImportedReads,
  type IntegrationSyncRun,
} from '@/lib/api/integrations';
import { performanceMutations, type PerformanceSyncEnqueueResponse } from '@/lib/api/performance';
import { queryKeys } from '@/lib/api/query-keys';
import { useProjectScope } from '@/lib/project/active-project-scope';
import { isSyncInFlight, pollSyncRun } from '@/lib/integrations/status';
import { useOnSettle } from '@/lib/jobs/use-on-settle';

type SyncBatch = { runs: PerformanceSyncEnqueueResponse; startedAt: string; refreshed?: true };

export function usePerformanceSync() {
  const { workspaceId, projectId } = useProjectScope();
  const client = useQueryClient();
  const batchKey = queryKeys.performance.syncBatch({ workspaceId, projectId });
  const { data: currentBatch = null } = useQuery<SyncBatch>({
    queryKey: batchKey,
    queryFn: skipToken,
    staleTime: Infinity,
    gcTime: Infinity,
  });
  const runs = currentBatch?.runs ?? [];
  const startedAt = currentBatch?.startedAt ?? null;
  const notice = currentBatch && !runs.length ? 'Nothing to sync yet.' : null;
  const mutation = useMutation(performanceMutations.syncNow({ workspaceId, projectId }));
  const start = () => {
    mutation
      .mutateAsync()
      .then((enqueued) =>
        client.setQueryData<SyncBatch>(batchKey, {
          runs: enqueued,
          startedAt: new Date().toISOString(),
        }),
      )
      .catch(() => undefined);
  };
  const runQueries = useQueries({
    queries: runs.map((run) => ({
      ...integrationsQueries.sync(workspaceId, run.connection_id, run.sync_run_id),
      refetchInterval: (query: { state: { data?: IntegrationSyncRun } }) =>
        pollSyncRun(query.state.data),
    })),
  });
  const enqueued = runs.length > 0;
  const settled =
    enqueued &&
    runQueries.every((query) => query.data !== undefined && !isSyncInFlight(query.data));
  let outcome: 'succeeded' | 'failed' | null = null;
  if (settled) {
    const allSucceeded = runQueries.every((query) => query.data?.status === 'succeeded');
    outcome = allSucceeded ? 'succeeded' : 'failed';
  }
  useOnSettle(settled && !currentBatch?.refreshed ? startedAt : null, () => {
    client.setQueryData<SyncBatch>(batchKey, (batch) => batch && { ...batch, refreshed: true });
    void refreshImportedReads(client);
  });
  return {
    mutation,
    start,
    notice,
    outcome,
    startedAt,
    syncing: enqueued && !settled,
    error: mutation.isError
      ? humanizeApiError(mutation.error, "Couldn't start the sync. Try again.").message
      : null,
  };
}
