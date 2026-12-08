import { useQuery, type QueryClient, type UseQueryResult } from '@tanstack/react-query';

import type { Project } from '@citeladder/contracts';
import { useDataSources } from '@/components/integrations/data-sources';
import { aiTrafficQueries } from '@/lib/api/ai-traffic';
import { commerceQueries } from '@/lib/api/commerce';
import { performanceQueries } from '@/lib/api/performance';
import { warmQuery } from '@/lib/api/query-client';
import { siteHealthQueries } from '@/lib/api/site-health-queries';
import { INITIAL_VISIBILITY_PARAMS } from '@/lib/api/visibility';
import { visibilityQueries } from '@/lib/api/visibility-queries';
import { TRAFFIC_RANGES } from '@/lib/config/crawl-logs';
import { INITIAL_DASHBOARD_PARAMS } from '@/lib/performance/performance';
import { DEFAULT_OVERVIEW_FILTERS, overviewSearch } from '@/lib/products/product-filters';

import type { AiTrafficOverview, AnalyticsRead, ChannelInputs, Read } from './channels';

type OverviewProject = Pick<Project, 'id' | 'workspace_id'>;

const COHORT = 'core';

const scopeOf = (project: OverviewProject) => ({
  workspaceId: project.workspace_id,
  projectId: project.id,
});

const overviewQueries = (project: OverviewProject) => {
  const scope = scopeOf(project);
  return {
    visibility: visibilityQueries.project(scope, INITIAL_VISIBILITY_PARAMS),
    topics: visibilityQueries.topics(scope, INITIAL_VISIBILITY_PARAMS),
    site: siteHealthQueries.dashboard(scope),
    shopping: commerceQueries.overview(scope, overviewSearch(DEFAULT_OVERVIEW_FILTERS)),
    search: performanceQueries.dashboard(scope, INITIAL_DASHBOARD_PARAMS),
    traffic: aiTrafficQueries.overview(scope, { range: TRAFFIC_RANGES[0].value }),
  };
};

export function readOf<T>(query: Pick<UseQueryResult<T>, 'data' | 'isError'>): Read<T> {
  if (query.data !== undefined) return { kind: 'loaded', data: query.data };
  return query.isError ? { kind: 'failed' } : { kind: 'loading' };
}

function useLatestPerception(project: OverviewProject, auditId: string | undefined) {
  return useQuery({
    ...visibilityQueries.perception(scopeOf(project), { audit_id: auditId, cohort: COHORT }),
    enabled: Boolean(auditId),
  });
}

function useAnalytics(
  project: OverviewProject,
  traffic: Read<AiTrafficOverview>,
): Read<AnalyticsRead> {
  const sources = useDataSources(project.workspace_id, project.id, ['ga4']);
  if (sources.error) return { kind: 'failed' };
  if (sources.loading) return { kind: 'loading' };
  if (sources.steps.get('ga4')?.kind !== 'ready')
    return { kind: 'loaded', data: { connected: false, visits: null, day: null } };
  if (traffic.kind !== 'loaded') return traffic;
  const latest = traffic.data.referrals.referral_volume.at(-1);
  return {
    kind: 'loaded',
    data: { connected: true, visits: latest?.value ?? null, day: latest?.date ?? null },
  };
}

export function useOverviewReads(project: OverviewProject) {
  const queries = overviewQueries(project);
  const visibility = useQuery(queries.visibility);
  const perception = useLatestPerception(project, visibility.data?.audit_id);
  const traffic = readOf(useQuery(queries.traffic));
  const channels: Omit<ChannelInputs, 'data'> = {
    visibility: readOf(visibility),
    perception: readOf(perception),
    site: readOf(useQuery(queries.site)),
    shopping: readOf(useQuery(queries.shopping)),
    search: readOf(useQuery(queries.search)),
    analytics: useAnalytics(project, traffic),
    traffic,
  };
  return { channels, topics: useQuery(queries.topics) };
}

export function warmOverview(client: QueryClient, project: OverviewProject) {
  const queries = overviewQueries(project);
  warmQuery(client, queries.visibility);
  warmQuery(client, queries.topics);
  warmQuery(client, queries.site);
  warmQuery(client, queries.shopping);
  warmQuery(client, queries.search);
  warmQuery(client, queries.traffic);
}
