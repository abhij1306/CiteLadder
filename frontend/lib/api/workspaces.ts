/**
 * Workspace reads: the person's memberships. This build has one local
 * workspace, so there are no member, invitation or Terms endpoints.
 */
import { queryOptions, type QueryClient } from '@tanstack/react-query';
import { z } from 'zod';

import { getBootstrapReadTimeoutMs } from '@/lib/config/operational';
import { type ApiRequestOptions } from './client';
import { expecting } from './request';
import { queryKeys } from './query-keys';
import { workspaceSchema } from '@citeladder/contracts/auth';

const workspaceListSchema = z.array(workspaceSchema);

export const workspacesApi = {
  list: async (options?: ApiRequestOptions) =>
    expecting(workspaceListSchema, 'workspaces.list').get('/workspaces', {
      ...options,
      workspaceId: null,
    }),
};

/**
 * Workspace reads. The membership list is a bootstrap read: it carries the
 * bounded bootstrap timeout, so a stall reaches the gate's retry notice in
 * seconds.
 */
export const workspaceQueries = {
  list: () =>
    queryOptions({
      queryKey: queryKeys.workspaces.list(),
      queryFn: ({ signal }) =>
        workspacesApi.list({ signal, timeoutMs: getBootstrapReadTimeoutMs() }),
    }),
};

/** Every workspace read. */
export const refreshWorkspaces = (client: QueryClient) =>
  client.invalidateQueries({ queryKey: queryKeys.workspaces.all });
