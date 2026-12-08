import { QueryClient, QueryObserver, type QueryKey } from '@tanstack/react-query';
import { afterEach, describe, expect, it } from 'vite-plus/test';

import { queryKeys } from '@/lib/api/query-keys';
import { writeStoredActiveWorkspaceId } from '@/lib/project/active-project-storage';

import {
  QUERY_CACHE_STORAGE_KEY,
  confirmQueryCacheOwner,
  persistQueryCache,
  restoreQueryCache,
  saveQueryCache,
} from './query-persistence';

const USER = '00000000-0000-4000-8000-000000000001';
const OTHER_USER = '00000000-0000-4000-8000-000000000002';
const WORKSPACE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const WORKSPACE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const PROJECT_A = '11111111-1111-4111-8111-111111111111';
const PROJECT_B = '22222222-2222-4222-8222-222222222222';
const RELEASE = 'release-1';

const disposers: (() => void)[] = [];

afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
  window.localStorage.clear();
});

function observe(client: QueryClient, queryKey: QueryKey, data: unknown) {
  client.setQueryData(queryKey, data);
  const observer = new QueryObserver(client, { queryKey, enabled: false });
  disposers.push(observer.subscribe(() => {}));
}

function signedInClient(workspaceId: string) {
  const client = new QueryClient();
  client.setQueryData(queryKeys.auth.me(), { id: USER, email: 'owner@example.test' });
  disposers.push(
    persistQueryCache(client, { release: RELEASE, activeWorkspaceId: () => workspaceId }),
  );
  return client;
}

function seedTwoWorkspaces(client: QueryClient) {
  observe(client, queryKeys.workspaces.list(), [{ id: WORKSPACE_A }, { id: WORKSPACE_B }]);
  observe(client, queryKeys.projects.summaries(WORKSPACE_A), [{ id: PROJECT_A }]);
  observe(client, queryKeys.projects.summaries(WORKSPACE_B), [{ id: PROJECT_B }]);
  observe(client, queryKeys.projects.detail(PROJECT_A), {
    id: PROJECT_A,
    workspace_id: WORKSPACE_A,
  });
  observe(client, queryKeys.projects.detail(PROJECT_B), {
    id: PROJECT_B,
    workspace_id: WORKSPACE_B,
  });
  observe(client, queryKeys.auth.security(), { sessions: 2 });
  client.setQueryData(queryKeys.policies.workspace(WORKSPACE_A), { unobserved: true });
}

function restoredKeys() {
  const next = new QueryClient();
  restoreQueryCache(next, RELEASE);
  return next
    .getQueryCache()
    .getAll()
    .map((query) => query.queryKey);
}

describe('persisted query cache', () => {
  it('keeps only the active workspace and the user lists when the page is left', () => {
    const client = signedInClient(WORKSPACE_A);
    const policies = queryKeys.policies.workspace(WORKSPACE_A);
    client.setQueryData(policies, { accepted: true });
    const policyObserver = new QueryObserver(client, {
      queryKey: policies,
      enabled: false,
      staleTime: Number.POSITIVE_INFINITY,
    });
    disposers.push(policyObserver.subscribe(() => {}));
    seedTwoWorkspaces(client);

    window.dispatchEvent(new Event('pagehide'));

    expect(restoredKeys()).toEqual([
      queryKeys.workspaces.list(),
      queryKeys.projects.summaries(WORKSPACE_A),
      queryKeys.projects.detail(PROJECT_A),
    ]);
  });

  it('saves when the tab is hidden, even while a saved read is refetching', () => {
    const client = signedInClient(WORKSPACE_A);
    observe(client, queryKeys.projects.summaries(WORKSPACE_A), [{ id: PROJECT_A }]);
    void client.fetchQuery({
      queryKey: queryKeys.projects.summaries(WORKSPACE_A),
      queryFn: () => new Promise<never>(() => {}),
      staleTime: 0,
    });
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });

    document.dispatchEvent(new Event('visibilitychange'));
    Reflect.deleteProperty(document, 'visibilityState');

    const next = new QueryClient();
    restoreQueryCache(next, RELEASE);
    expect(next.getQueryData(queryKeys.projects.summaries(WORKSPACE_A))).toEqual([
      { id: PROJECT_A },
    ]);
    expect(next.getQueryState(queryKeys.projects.summaries(WORKSPACE_A))?.fetchStatus).toBe('idle');
  });

  it('forgets the saved workspace when the user switches workspace', () => {
    writeStoredActiveWorkspaceId(WORKSPACE_A);
    const client = signedInClient(WORKSPACE_A);
    seedTwoWorkspaces(client);
    window.dispatchEvent(new Event('pagehide'));
    expect(window.localStorage.getItem(QUERY_CACHE_STORAGE_KEY)).not.toBeNull();

    writeStoredActiveWorkspaceId(WORKSPACE_B);
    expect(window.localStorage.getItem(QUERY_CACHE_STORAGE_KEY)).toBeNull();

    window.dispatchEvent(new Event('pagehide'));
    expect(window.localStorage.getItem(QUERY_CACHE_STORAGE_KEY)).not.toBeNull();
    writeStoredActiveWorkspaceId(null);
    expect(window.localStorage.getItem(QUERY_CACHE_STORAGE_KEY)).toBeNull();
  });

  it('drops a restored cache that belongs to another signed-in user', () => {
    saveQueryCache(seeded(), { release: RELEASE, activeWorkspaceId: () => WORKSPACE_A });
    const same = new QueryClient();
    restoreQueryCache(same, RELEASE);
    expect(confirmQueryCacheOwner(same, { userId: USER, workspaceIds: [WORKSPACE_A] })).toBe(true);
    expect(same.getQueryData(queryKeys.projects.summaries(WORKSPACE_A))).toEqual([
      { id: PROJECT_A },
    ]);

    const other = new QueryClient();
    restoreQueryCache(other, RELEASE);
    expect(confirmQueryCacheOwner(other, { userId: OTHER_USER, workspaceIds: [WORKSPACE_A] })).toBe(
      false,
    );
    expect(other.getQueryData(queryKeys.projects.summaries(WORKSPACE_A))).toBeUndefined();
    expect(window.localStorage.getItem(QUERY_CACHE_STORAGE_KEY)).toBeNull();
  });

  it('drops a restored cache whose workspace the user no longer belongs to', () => {
    saveQueryCache(seeded(), { release: RELEASE, activeWorkspaceId: () => WORKSPACE_A });
    const left = new QueryClient();
    restoreQueryCache(left, RELEASE);

    expect(confirmQueryCacheOwner(left, { userId: USER, workspaceIds: [WORKSPACE_B] })).toBe(false);
    expect(left.getQueryData(queryKeys.projects.summaries(WORKSPACE_A))).toBeUndefined();
    expect(window.localStorage.getItem(QUERY_CACHE_STORAGE_KEY)).toBeNull();
  });

  it('ignores a cache written by another release', () => {
    saveQueryCache(seeded(), { release: RELEASE, activeWorkspaceId: () => WORKSPACE_A });
    const next = new QueryClient();

    restoreQueryCache(next, 'release-2');

    expect(next.getQueryData(queryKeys.projects.summaries(WORKSPACE_A))).toBeUndefined();
    expect(window.localStorage.getItem(QUERY_CACHE_STORAGE_KEY)).toBeNull();
  });
});

function seeded() {
  const client = new QueryClient();
  client.setQueryData(queryKeys.auth.me(), { id: USER, email: 'owner@example.test' });
  observe(client, queryKeys.projects.summaries(WORKSPACE_A), [{ id: PROJECT_A }]);
  return client;
}
