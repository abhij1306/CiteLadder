import type { QueryClient } from '@tanstack/react-query';

import { warmQuery } from '@/lib/api/query-client';
import type { ProjectScope } from '@/lib/api/query-keys/scope';
import { INITIAL_VISIBILITY_PARAMS, type SourceSelectionParams } from '@/lib/api/visibility';
import { visibilityQueries } from '@/lib/api/visibility-queries';
import { TABLE_DEFAULT_PAGE_SIZE } from '@/lib/config/tables';
import type { TrendGranularity } from '@/lib/visibility/trends';

export const SOURCE_DOMAIN_OPTIONS = 50;

export type SourceScope = {
  dimension: 'domain' | 'url';
  domain: string | null;
  cursor: string | null;
  asOf: string | null;
  sourceType: string | null;
  gapOnly: boolean;
  pageSize: number;
};

export type SeriesScope = Pick<SourceScope, 'dimension' | 'domain' | 'sourceType'> & {
  url?: string | null;
};

function set<T>(value: T | null | undefined): T | undefined {
  return value ?? undefined;
}

export function seriesGranularity(granularity: TrendGranularity) {
  return granularity === 'run' ? 'day' : granularity;
}

export function sourcesParams(selection: SourceSelectionParams, scope: SourceScope) {
  return {
    ...selection,
    domain: set(scope.domain),
    source_type: set(scope.sourceType),
    standing: scope.gapOnly ? ('gap' as const) : undefined,
    dimension: scope.dimension,
    cursor: set(scope.cursor),
    as_of: set(scope.asOf),
    limit: scope.pageSize,
  };
}

export function unfilteredSourcesMatch(
  selection: SourceSelectionParams,
  scope: Pick<SourceScope, 'dimension' | 'domain'>,
) {
  return {
    ...selection,
    dimension: scope.dimension,
    domain: set(scope.domain),
    source_type: undefined,
    standing: undefined,
  };
}

export function sourceSeriesParams(
  selection: SourceSelectionParams,
  scope: SeriesScope,
  granularity: TrendGranularity,
) {
  return {
    ...selection,
    dimension: scope.dimension,
    granularity: seriesGranularity(granularity),
    domain: set(scope.domain),
    url: set(scope.url),
    source_type: set(scope.sourceType),
  };
}

export function firstSourcesPage(
  dimension: SourceScope['dimension'],
  domain: string | null = null,
): SourceScope {
  return {
    dimension,
    domain,
    cursor: null,
    asOf: null,
    sourceType: null,
    gapOnly: false,
    pageSize: TABLE_DEFAULT_PAGE_SIZE,
  };
}

export function warmSourceTab(client: QueryClient, scope: ProjectScope, tab: string | null) {
  const selection = INITIAL_VISIBILITY_PARAMS;
  if (tab === 'read-not-cited') {
    warmQuery(
      client,
      visibilityQueries.sourceNearMisses(scope, { ...selection, limit: TABLE_DEFAULT_PAGE_SIZE }),
    );
    return;
  }
  if (tab !== null && tab !== 'domains' && tab !== 'urls') return;
  const dimension = tab === 'urls' ? 'url' : 'domain';
  warmQuery(
    client,
    visibilityQueries.sources(scope, sourcesParams(selection, firstSourcesPage(dimension))),
  );
  warmQuery(
    client,
    visibilityQueries.sourceSeries(
      scope,
      sourceSeriesParams(selection, { dimension, domain: null, sourceType: null }, 'run'),
    ),
  );
  if (dimension === 'url') {
    const options = unfilteredSourcesMatch(selection, { dimension: 'domain', domain: null });
    warmQuery(
      client,
      visibilityQueries.sources(scope, { ...options, limit: SOURCE_DOMAIN_OPTIONS }),
    );
  }
}
