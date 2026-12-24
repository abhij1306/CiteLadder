/**
 * TanStack Query client factory + retry policy.
 *
 * `shouldRetryQuery`: retry transient failures only — network errors and
 * 408/429/5xx — capped at 2 attempts. 4xx (except 408/429) and aborts never
 * retry. When the backend (or the A3 timeout surface) classifies the failure
 * with an explicit `retryable` flag, that classification wins — an A3
 * `request_timeout` ApiError carries `retryable: true` and slots in here.
 * Read-mostly projections stay fresh for 60s and remain recoverable from the
 * cache for 30 minutes. Explicit polling intervals still own live workflows;
 * these defaults do not replace or slow their timers. Mutations never
 * auto-retry.
 */
import {
  QueryCache,
  QueryClient,
  type Query,
  type FetchQueryOptions,
  type QueryKey,
} from '@tanstack/react-query';

import {
  QUERY_NETWORK_ERROR_RETRIES,
  QUERY_RETRY_AFTER_MAX_MS,
  QUERY_RETRY_DELAY_MS,
  QUERY_SERVER_ERROR_RETRIES,
} from '@/lib/config/operational';
import { isRecord } from '@/lib/utils';

import { ApiError, httpErrorStatus, isAbortError, isRefusal } from './errors';
import { isAccessRecoveryQuery, isWorkspaceAccessKey } from './query-keys/core';

export const FIRST_CURSOR: string | undefined = undefined;

export function warmQuery<TQueryFnData, TError, TData, TQueryKey extends QueryKey>(
  client: QueryClient,
  options: FetchQueryOptions<TQueryFnData, TError, TData, TQueryKey>,
): void {
  if (client.getQueryCache().find({ queryKey: options.queryKey })?.state.status === 'error') {
    return;
  }
  void client.prefetchQuery(options);
}

export function readFromIntent<TData, TKey extends QueryKey>(
  client: QueryClient,
  options: FetchQueryOptions<TData, Error, TData, TKey>,
): Promise<TData | null> {
  if (client.getQueryState(options.queryKey)?.status === 'error') return Promise.resolve(null);
  return client.fetchQuery(options).catch(() => null);
}

export function shouldRetryQuery(failureCount: number, error: unknown) {
  if (isAbortError(error)) return false;
  if (error instanceof ApiError && error.code === 'request_timeout') return false;
  const status = httpErrorStatus(error);
  if (status === undefined && !(error instanceof ApiError)) {
    return failureCount < QUERY_NETWORK_ERROR_RETRIES;
  }
  if (failureCount >= QUERY_SERVER_ERROR_RETRIES) return false;
  if (error instanceof ApiError && typeof error.retryable === 'boolean') {
    return error.retryable;
  }
  return status === 408 || status === 429 || (status !== undefined && status >= 500);
}

export function queryRetryDelay(_failureCount: number, error: unknown) {
  const after = error instanceof ApiError ? error.retryAfterSeconds : undefined;
  if (after === undefined) return QUERY_RETRY_DELAY_MS;
  const wait = Math.min(after * 1000, QUERY_RETRY_AFTER_MAX_MS);
  return Math.round(wait * (0.5 + Math.random() / 2));
}

export function retainPreviousDataForScope<TData>(
  scopeId: string,
  previousData: TData | undefined,
  previousQuery: { queryKey: readonly unknown[] } | undefined,
): TData | undefined {
  return previousQuery?.queryKey.includes(scopeId) ? previousData : undefined;
}

export function keepScope(scopeId: string) {
  return <TData>(
    previousData: TData | undefined,
    previousQuery: { queryKey: readonly unknown[] } | undefined,
  ): TData | undefined => retainPreviousDataForScope(scopeId, previousData, previousQuery);
}

export function retainSameShapeData<TData>(
  scope: Readonly<{ scopeId: string; shape: Readonly<Record<string, unknown>> }>,
  previousData: TData | undefined,
  previousQuery: { queryKey: readonly unknown[] } | undefined,
): TData | undefined {
  const sameShape = previousQuery?.queryKey.some(
    (part) =>
      isRecord(part) && Object.entries(scope.shape).every(([key, value]) => part[key] === value),
  );
  return sameShape
    ? retainPreviousDataForScope(scope.scopeId, previousData, previousQuery)
    : undefined;
}

let appQueryClient: QueryClient | undefined;

export function getAppQueryClient(): QueryClient {
  appQueryClient ??= createAppQueryClient();
  return appQueryClient;
}

export function setAppQueryClient(client: QueryClient | undefined) {
  appQueryClient = client;
}

export function dropProductReads(client: QueryClient) {
  const predicate = (query: Query) => !isAccessRecoveryQuery(query);
  void client.cancelQueries({ predicate });
  client.removeQueries({ predicate });
}

export function createAppQueryClient() {
  const client: QueryClient = new QueryClient({
    queryCache: new QueryCache({
      onError: (error, query) => {
        if (!isRefusal(error) || query.queryKey[0] === 'auth') return;
        query.setState({ data: undefined, dataUpdatedAt: 0 });
        if (isWorkspaceAccessKey(query.queryKey)) dropProductReads(client);
      },
    }),
    defaultOptions: {
      queries: {
        retry: shouldRetryQuery,
        retryDelay: queryRetryDelay,
        staleTime: 60_000,
        gcTime: 30 * 60_000,
        refetchOnWindowFocus: false,
      },
      mutations: {
        retry: false,
      },
    },
  });
  return client;
}
