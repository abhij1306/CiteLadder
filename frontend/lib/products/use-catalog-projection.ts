import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query';

import type { CommerceCatalog, CommerceProjection } from '@citeladder/contracts/commerce-suite';
import { commerceQueries, refreshCatalog } from '@/lib/api/commerce';
import { ACTIVE_RUN_POLL_MS } from '@/lib/config/operational';
import { useOnSettle } from '@/lib/jobs/use-on-settle';
import { useActiveWorkspaceId } from '@/lib/project/project-context';

export function useCatalogProjection(
  projectId: string,
  catalog: Pick<UseQueryResult<CommerceCatalog>, 'data' | 'dataUpdatedAt'>,
): CommerceProjection | undefined {
  const workspaceId = useActiveWorkspaceId();
  const client = useQueryClient();
  const catalogInFlight = Boolean(catalog.data?.projection.in_flight);
  const poll = useQuery({
    ...commerceQueries.catalogProjection({ workspaceId, projectId }),
    enabled: catalogInFlight,
    refetchInterval: ACTIVE_RUN_POLL_MS,
  });
  const newer = poll.data !== undefined && poll.dataUpdatedAt >= catalog.dataUpdatedAt;
  const terminalized = catalogInFlight && newer && poll.data?.in_flight === 0;
  useOnSettle(terminalized ? `${projectId}:${poll.dataUpdatedAt}` : null, () => {
    void refreshCatalog(client, projectId, { joinInFlight: true });
  });
  return newer ? poll.data : catalog.data?.projection;
}
