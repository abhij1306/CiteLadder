import {
  dehydrate,
  hashKey,
  hydrate,
  type DehydratedState,
  type Query,
  type QueryClient,
} from '@tanstack/react-query';
import { z } from 'zod';

import {
  PERSISTED_QUERY_CACHE_MAX_AGE_MS,
  PERSISTED_QUERY_CACHE_MAX_CHARS,
} from '@/lib/config/operational';

import { authQueries } from '@/lib/api/auth';
import { queryKeys } from '@/lib/api/query-keys';

export const QUERY_CACHE_STORAGE_KEY = 'citeladder.query-cache';
const FORMAT = 1;

const PRIVATE_DOMAINS: ReadonlySet<unknown> = new Set(['auth', 'api-keys', 'mcp-connections']);

const dehydratedQuerySchema = z.object({
  queryKey: z.array(z.unknown()).readonly(),
  queryHash: z.string(),
  dehydratedAt: z.number(),
  state: z.object({
    data: z.unknown(),
    dataUpdateCount: z.number(),
    dataUpdatedAt: z.number(),
    error: z.null(),
    errorUpdateCount: z.number(),
    errorUpdatedAt: z.number(),
    fetchFailureCount: z.number(),
    fetchFailureReason: z.null(),
    fetchMeta: z.null(),
    isInvalidated: z.boolean(),
    status: z.literal('success'),
    fetchStatus: z.literal('idle'),
  }),
}) satisfies z.ZodType<DehydratedState['queries'][number]>;

const envelopeSchema = z.object({
  format: z.literal(FORMAT),
  release: z.string(),
  userId: z.string(),
  workspaceId: z.string(),
  savedAt: z.number(),
  state: z.object({ queries: z.array(dehydratedQuerySchema), mutations: z.array(z.unknown()) }),
});

const projectWorkspaceSchema = z.object({ workspace_id: z.string() });

export type PersistenceContext = Readonly<{
  release: string;
  activeWorkspaceId: () => string | null;
}>;

type CacheOwner = Readonly<{ userId: string; workspaceId: string }>;

export type SignedInMember = Readonly<{ userId: string; workspaceIds: readonly string[] }>;

const restoredOwners = new WeakMap<QueryClient, CacheOwner>();
const discarded = new WeakSet<QueryClient>();

function storage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

function isPlainJson(value: unknown): boolean {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (Array.isArray(value)) return value.every((item) => item !== undefined && isPlainJson(item));
  if (typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  return Object.values(value).every((item) => item === undefined || isPlainJson(item));
}

function inWorkspace(query: Query, workspaceId: string): boolean {
  const key = query.queryKey;
  if (key.includes(workspaceId)) return true;
  if (queryKeys.projects.isDetail(key))
    return projectWorkspaceSchema.safeParse(query.state.data).data?.workspace_id === workspaceId;
  return [queryKeys.workspaces.list(), queryKeys.providers.catalog()].some(
    (userKey) => hashKey(userKey) === query.queryHash,
  );
}

function neverStale(query: Query): boolean {
  return query.observers.some(
    ({ options: { staleTime } }) =>
      staleTime === 'static' || staleTime === Number.POSITIVE_INFINITY,
  );
}

function persistable(query: Query, workspaceId: string): boolean {
  return (
    query.state.status === 'success' &&
    !neverStale(query) &&
    query.getObserversCount() > 0 &&
    !PRIVATE_DOMAINS.has(query.queryKey[0]) &&
    inWorkspace(query, workspaceId) &&
    isPlainJson(query.state.data)
  );
}

export function forgetQueryCache(): void {
  try {
    storage()?.removeItem(QUERY_CACHE_STORAGE_KEY);
  } catch {}
}

export function discardQueryCache(client: QueryClient): void {
  discarded.add(client);
  restoredOwners.delete(client);
  forgetQueryCache();
}

export function saveQueryCache(client: QueryClient, context: PersistenceContext): void {
  const store = storage();
  const workspaceId = context.activeWorkspaceId();
  const userId = client.getQueryData(authQueries.me().queryKey)?.id;
  if (!store || discarded.has(client) || !workspaceId || !userId) return;
  const state = dehydrate(client, {
    shouldDehydrateQuery: (query) => persistable(query, workspaceId),
    shouldDehydrateMutation: () => false,
  });
  const queries = state.queries.map((query) => ({
    ...query,
    state: { ...query.state, fetchStatus: 'idle', fetchMeta: null },
  }));
  const serialized = JSON.stringify({
    format: FORMAT,
    release: context.release,
    userId,
    workspaceId,
    savedAt: Date.now(),
    state: { queries, mutations: [] },
  });
  try {
    if (serialized.length > PERSISTED_QUERY_CACHE_MAX_CHARS)
      store.removeItem(QUERY_CACHE_STORAGE_KEY);
    else store.setItem(QUERY_CACHE_STORAGE_KEY, serialized);
  } catch {
    forgetQueryCache();
  }
}

function readEnvelope(release: string) {
  let raw: string | null = null;
  try {
    raw = storage()?.getItem(QUERY_CACHE_STORAGE_KEY) ?? null;
  } catch {
    return null;
  }
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const envelope = envelopeSchema.safeParse(parsed).data;
  if (envelope?.release !== release) return null;
  const age = Date.now() - envelope.savedAt;
  return age >= 0 && age <= PERSISTED_QUERY_CACHE_MAX_AGE_MS ? envelope : null;
}

export function restoreQueryCache(client: QueryClient, release: string): void {
  const envelope = readEnvelope(release);
  if (!envelope) {
    forgetQueryCache();
    return;
  }
  hydrate(client, { queries: envelope.state.queries, mutations: [] });
  const restored = new Set(envelope.state.queries.map((query) => query.queryHash));
  void client.invalidateQueries({
    predicate: (query) => restored.has(query.queryHash),
    refetchType: 'none',
  });
  restoredOwners.set(client, { userId: envelope.userId, workspaceId: envelope.workspaceId });
}

export function hasRestoredQueryCache(client: QueryClient): boolean {
  return restoredOwners.has(client);
}

export function confirmQueryCacheOwner(
  client: QueryClient,
  signedIn: SignedInMember | null,
): boolean {
  const owner = restoredOwners.get(client);
  restoredOwners.delete(client);
  if (owner === undefined) return true;
  if (signedIn?.userId === owner.userId && signedIn.workspaceIds.includes(owner.workspaceId))
    return true;
  forgetQueryCache();
  client.removeQueries({ predicate: (query) => query.queryKey[0] !== 'auth' });
  return false;
}

export function persistQueryCache(client: QueryClient, context: PersistenceContext): () => void {
  const save = () => saveQueryCache(client, context);
  const saveWhenHidden = () => {
    if (document.visibilityState === 'hidden') save();
  };
  window.addEventListener('pagehide', save);
  document.addEventListener('visibilitychange', saveWhenHidden);
  return () => {
    window.removeEventListener('pagehide', save);
    document.removeEventListener('visibilitychange', saveWhenHidden);
  };
}
