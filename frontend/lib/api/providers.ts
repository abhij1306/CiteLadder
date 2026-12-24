/**
 * Providers domain endpoints: BYOK provider-connections CRUD + connection
 * test + provider-catalog. The API key is write-only — it is sent on create but
 * is **never** present on any response. Every response passes
 * through `strictValidate`.
 */
import { queryOptions, type QueryClient } from '@tanstack/react-query';
import { z } from 'zod';

import { apiClient, type ApiRequestOptions } from './client';
import { expecting } from './request';
import { queryKeys } from './query-keys';
import {
  connectionTestResultSchema,
  providerConnectionStatesSchema,
  providerCatalogSchema,
  providerConnectionSchema,
} from '@citeladder/contracts/providers';
import type {
  ProviderConnectionCreateRequest,
  ProviderConnectionUpdateRequest,
} from '@citeladder/contracts/provider-requests';

const connectionListSchema = z.array(providerConnectionSchema);

export const providersApi = {
  listConnections: async (options?: ApiRequestOptions) =>
    expecting(connectionListSchema, 'providers.listConnections').get(
      '/provider-connections',
      options,
    ),
  createConnection: async (input: ProviderConnectionCreateRequest, options?: ApiRequestOptions) =>
    expecting(providerConnectionSchema, 'providers.createConnection').post(
      '/provider-connections',
      input,
      options,
    ),
  updateConnection: async (
    connectionId: string,
    input: ProviderConnectionUpdateRequest,
    options?: ApiRequestOptions,
  ) =>
    expecting(providerConnectionSchema, 'providers.updateConnection').patch(
      `/provider-connections/${connectionId}`,
      input,
      options,
    ),
  deleteConnection: (connectionId: string, options?: ApiRequestOptions) =>
    apiClient.delete<void>(`/provider-connections/${connectionId}`, options),
  testConnection: async (connectionId: string, options?: ApiRequestOptions) =>
    expecting(connectionTestResultSchema, 'providers.testConnection').post(
      `/provider-connections/${connectionId}/test`,
      undefined,
      options,
    ),
  getCatalog: async (options?: ApiRequestOptions) =>
    expecting(providerCatalogSchema, 'providers.getCatalog').get('/provider-catalog', options),
  getConnectionStates: async (options?: ApiRequestOptions) =>
    expecting(providerConnectionStatesSchema, 'providers.getConnectionStates').get(
      '/provider-connections/states',
      options,
    ),
};

export const providerQueries = {
  catalog: () =>
    queryOptions({
      queryKey: queryKeys.providers.catalog(),
      queryFn: ({ signal }) => providersApi.getCatalog({ signal, workspaceId: null }),
    }),
  connections: (workspaceId: string | null) =>
    queryOptions({
      queryKey: queryKeys.providers.connections(workspaceId ?? 'unresolved'),
      queryFn: ({ signal }) => providersApi.listConnections({ signal, workspaceId }),
    }),
  states: (workspaceId: string | null) =>
    queryOptions({
      queryKey: queryKeys.providers.states(workspaceId ?? 'unresolved'),
      queryFn: ({ signal }) => providersApi.getConnectionStates({ signal, workspaceId }),
    }),
};

export const refreshProviderReads = (client: QueryClient) =>
  Promise.all([
    client.invalidateQueries({ queryKey: queryKeys.providers.allConnections() }),
    client.invalidateQueries({ queryKey: queryKeys.providers.allStates() }),
  ]);
