import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import { providerQueries } from '@/lib/api/providers';
import { useActiveWorkspaceId } from '@/lib/project/project-context';

import { buildEngineCards, buildProviderGroups } from './catalog';

export function useProviderGroups() {
  const workspaceId = useActiveWorkspaceId();
  const catalogQuery = useQuery(providerQueries.catalog());
  const connectionsQuery = useQuery({
    ...providerQueries.connections(workspaceId),
    enabled: workspaceId !== null,
  });
  const statesQuery = useQuery({
    ...providerQueries.states(workspaceId),
    enabled: workspaceId !== null,
  });
  const catalog = catalogQuery.data;
  const states = statesQuery.data?.providers;
  const groups = useMemo(
    () => buildProviderGroups(buildEngineCards(catalog, states)),
    [catalog, states],
  );
  return { catalogQuery, connectionsQuery, groups };
}
