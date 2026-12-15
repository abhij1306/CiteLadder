import { useQuery } from '@tanstack/react-query';

import { keepScope } from '@/lib/api/query-client';
import type { VisibilityCohortParam } from '@/lib/api/visibility';
import { visibilityQueries } from '@/lib/api/visibility-queries';
import type { ActiveProjectScope } from '@/lib/project/active-project-scope';
import { useProjectMarketsState } from '@/lib/project/use-project-markets';

export function useMarketVisibility(
  requestScope: Pick<ActiveProjectScope, 'workspaceId' | 'projectId'>,
  params: { cohort: VisibilityCohortParam; topic?: string; persona?: string },
  onInsights: boolean,
) {
  const { workspaceId, projectId } = requestScope;
  const marketsState = useProjectMarketsState(projectId, workspaceId);
  const markets = marketsState.kind === 'loaded' ? marketsState.markets : [];
  const marketRowsQuery = useQuery({
    ...visibilityQueries.markets(requestScope, params),
    enabled: onInsights && markets.length > 1,
    placeholderData: keepScope(projectId),
  });
  return { markets, marketsState, marketRowsQuery };
}
