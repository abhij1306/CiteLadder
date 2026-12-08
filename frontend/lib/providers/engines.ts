import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';

import { providersApi } from '@/lib/api/providers';
import { queryKeys } from '@/lib/api/query-keys';
import type {
  LogicalEngine,
  ProviderCatalog,
  SurfaceKind,
  TransportProvider,
} from '@citeladder/contracts';

import { TRANSPORT_LABELS } from './catalog';

type EngineCatalog = {
  order: readonly LogicalEngine[];
  label: (key: string) => string;
  provider: (key: string) => string | null;
  surfaceKind: (key: string) => SurfaceKind | null;
  isObserved: (key: string) => boolean;
  isSearchSurface: (key: string) => boolean;
  transport: (key: string) => TransportProvider | null;
};

export function engineCatalog(catalog: ProviderCatalog | undefined): EngineCatalog {
  const engines = catalog?.engines ?? [];
  const byKey = new Map<string, (typeof engines)[number]>(
    engines.map((engine) => [engine.logical_engine, engine]),
  );
  const named = new Map<string, number>();
  for (const engine of engines) named.set(engine.label, (named.get(engine.label) ?? 0) + 1);
  const transport = (key: string) => byKey.get(key)?.routes[0]?.transport_provider ?? null;
  const provider = (key: string) => {
    const engine = byKey.get(key);
    const via = transport(key);
    if (!engine || !via || (named.get(engine.label) ?? 0) < 2) return null;
    return TRANSPORT_LABELS[via];
  };
  const surfaceKind = (key: string) => byKey.get(key)?.routes[0]?.surface_kind ?? null;
  const isObserved = (key: string) => {
    const kind = surfaceKind(key);
    return kind !== null && kind !== 'llm';
  };
  return {
    order: engines.map((engine) => engine.logical_engine),
    label: (key) => byKey.get(key)?.label ?? key,
    provider,
    surfaceKind,
    isObserved,
    isSearchSurface: (key) => surfaceKind(key) === 'search_ai',
    transport,
  };
}

export function useEngineCatalog(): EngineCatalog {
  const { data } = useQuery({
    queryKey: queryKeys.providers.catalog(),
    queryFn: ({ signal }) => providersApi.getCatalog({ signal, workspaceId: null }),
    staleTime: Infinity,
  });
  return useMemo(() => engineCatalog(data), [data]);
}
