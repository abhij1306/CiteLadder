import { useCallback, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';

import { retainSameShapeData, warmQuery } from '@/lib/api/query-client';
import type { ProjectScope } from '@/lib/api/query-keys/scope';
import { visibilityQueries } from '@/lib/api/visibility-queries';
import { TABLE_DEFAULT_PAGE_SIZE } from '@/lib/config/tables';
import type { SourceFilters } from '@/components/visibility/source-rows';
import type { useVisibilityQueries } from '@/lib/visibility/use-visibility-dashboard';
import {
  firstSourcesPage,
  SOURCE_DOMAIN_OPTIONS,
  sourceSeriesParams,
  sourcesParams,
  unfilteredSourcesMatch,
  type SeriesScope,
  type SourceScope,
} from '@/lib/visibility/source-reads';
import { availableTypes, type SourcesData } from '@/lib/visibility/sources';

export type SourceQueries = ReturnType<typeof useVisibilityQueries>;

function set<T>(value: T | null | undefined): T | undefined {
  return value ?? undefined;
}

function selectionParams(
  filters: Pick<SourceFilters, 'engine' | 'cohort'>,
  queries: SourceQueries,
) {
  return {
    audit_id: queries.selectedRunIds ? undefined : set(queries.activeRunId),
    audit_ids: queries.selectedRunIds,
    engine: set(filters.engine === 'all' ? null : filters.engine),
    cohort: filters.cohort,
  };
}

export function topicSelectionParams(
  filters: Pick<SourceFilters, 'engine' | 'cohort'>,
  queries: SourceQueries,
) {
  return { ...selectionParams(filters, queries), topic: queries.topic };
}

export type WindowFilters = Pick<SourceFilters, 'engine' | 'cohort' | 'market' | 'selectedRunId'>;

export function windowSelectionParams(filters: WindowFilters, queries: SourceQueries) {
  const engine = set(filters.engine === 'all' ? null : filters.engine);
  if (queries.selectionMode === 'range')
    return { market: set(filters.market), engine, cohort: filters.cohort, ...queries.window };
  return {
    audit_id: set(filters.selectedRunId ?? queries.activeRunId),
    engine,
    cohort: filters.cohort,
  };
}

export function windowSelectionReady(filters: WindowFilters, queries: SourceQueries): boolean {
  if (!queries.selectionReady) return false;
  return queries.selectionMode === 'range' || Boolean(filters.selectedRunId ?? queries.activeRunId);
}

export function selectionEnabled(queries: SourceQueries): boolean {
  return Boolean(queries.activeRunId && queries.selectedRunIds?.length !== 0);
}

function projectScope(queries: SourceQueries): ProjectScope {
  return { workspaceId: queries.workspaceId, projectId: queries.projectId };
}

export function useSourceAnalysis(queries: SourceQueries, scope: SourceScope) {
  const params = sourcesParams(queries.sourceSelection, scope);
  const sourceQuery = useQuery({
    ...visibilityQueries.sources(projectScope(queries), params),
    enabled: queries.selectionKnown,
    placeholderData: (data, query) =>
      retainSameShapeData(
        { scopeId: queries.projectId, shape: { dimension: scope.dimension } },
        data,
        query,
      ),
  });
  return { params, sourceQuery };
}

export function useSourceSeries(
  filters: SourceFilters,
  queries: SourceQueries,
  scope: SeriesScope & { enabled?: boolean },
) {
  const params = sourceSeriesParams(queries.sourceSelection, scope, filters.granularity);
  return useQuery({
    ...visibilityQueries.sourceSeries(projectScope(queries), params),
    enabled: queries.selectionKnown && scope.enabled !== false,
    placeholderData: (data, query) =>
      retainSameShapeData(
        { scopeId: queries.projectId, shape: { dimension: scope.dimension } },
        data,
        query,
      ),
  });
}

export function useSourceUrl(queries: SourceQueries, url: string | null) {
  return useQuery({
    ...visibilityQueries.sourceUrl(projectScope(queries), {
      ...queries.sourceSelection,
      url: url ?? '',
    }),
    enabled: queries.selectionKnown && Boolean(url),
  });
}

export function useSourceIntent(filters: SourceFilters, queries: SourceQueries) {
  const client = useQueryClient();
  const scope = projectScope(queries);
  const selection = queries.sourceSelection;
  const series = (target: SeriesScope) =>
    warmQuery(
      client,
      visibilityQueries.sourceSeries(
        scope,
        sourceSeriesParams(selection, target, filters.granularity),
      ),
    );
  return {
    domain: (domain: string) => {
      warmQuery(
        client,
        visibilityQueries.sources(scope, sourcesParams(selection, firstSourcesPage('url', domain))),
      );
      series({ dimension: 'url', domain, sourceType: null });
    },
    url: (url: string) => {
      warmQuery(client, visibilityQueries.sourceUrl(scope, { ...selection, url }));
      series({ dimension: 'url', domain: null, sourceType: null, url });
    },
  };
}

type SourceParams = ReturnType<typeof sourcesParams>;

function useCachedSources(
  queries: SourceQueries,
  match: Partial<SourceParams>,
): SourcesData | undefined {
  const client = useQueryClient();
  const { queryKey } = visibilityQueries.sources(projectScope(queries), match);
  const subscribe = useCallback(
    (onChange: () => void) => client.getQueryCache().subscribe(onChange),
    [client],
  );
  const widest = () =>
    client
      .getQueriesData<SourcesData>({ queryKey })
      .reduce<SourcesData | undefined>(
        (best, [, data]) => (data && data.items.length > (best?.items.length ?? -1) ? data : best),
        undefined,
      );
  return useSyncExternalStore(subscribe, widest);
}

type OptionScope = Pick<SourceScope, 'dimension' | 'domain'> & {
  enabled: boolean;
  fetchMissing: boolean;
};

function useSourceOptions(queries: SourceQueries, scope: OptionScope & { limit: number }) {
  const match = unfilteredSourcesMatch(queries.sourceSelection, scope);
  const cached = useCachedSources(queries, match);
  const fallback = useQuery({
    ...visibilityQueries.sources(projectScope(queries), { ...match, limit: scope.limit }),
    enabled: scope.enabled && scope.fetchMissing && !cached && queries.selectionKnown,
  });
  return cached ?? fallback.data;
}

export function useSourceDomains(queries: SourceQueries, enabled: boolean) {
  const data = useSourceOptions(queries, {
    dimension: 'domain',
    domain: null,
    enabled,
    fetchMissing: true,
    limit: SOURCE_DOMAIN_OPTIONS,
  });
  return (data?.items ?? []).map((item) => item.key).filter(Boolean);
}

export function useSourceTypes(queries: SourceQueries, scope: OptionScope) {
  const data = useSourceOptions(queries, { ...scope, limit: TABLE_DEFAULT_PAGE_SIZE });
  return availableTypes(data?.category_totals, scope.dimension);
}
