/**
 * Integrations domain endpoints: GSC/GA4/Bing connection management —
 * list, test, sync, sync-run detail, disconnect — plus the OAuth
 * start URL used for full-page 302 navigation.
 *
 * Owns transport for the integrations slice. Every JSON response passes
 * through `strictValidate` (fail loud on any drift). All paths are relative
 * `/api/v1` (same-origin proxy). Tokens are Fernet-encrypted
 * on the backend grant and are NEVER present on any response — the
 * integration response schemas throw on any leaked token-shaped key.
 */
import { mutationOptions, queryOptions, skipToken, type QueryClient } from '@tanstack/react-query';
import type { z } from 'zod';

import { API_BASE_URL } from '@/lib/config/operational';
import { apiClient, type ApiRequestOptions } from './client';
import { startInteractiveWork } from './interactive-work';
import { queryKeys } from './query-keys';
import {
  integrationBackfillProgressSchema,
  integrationConnectionListSchema,
  integrationConnectionSchema,
  integrationPropertyListSchema,
  integrationPropertyMappingListSchema,
  integrationPropertyMappingSchema,
  integrationSyncEnqueueSchema,
  integrationSyncRunSchema,
  integrationTestResultSchema,
  type integrationPropertySchema,
  type integrationProviderSchema,
  type BigCommerceConnectRequest,
  type IntegrationPropertyDiscoveryRequest,
  type IntegrationPropertyMappingRequest,
  type IntegrationSyncRequest,
} from '@citeladder/contracts/integrations';
import { strictValidate } from '@citeladder/contracts/validation';

export type IntegrationProvider = z.infer<typeof integrationProviderSchema>;
export type IntegrationConnection = z.infer<typeof integrationConnectionSchema>;
export type AnalyticsConnection = IntegrationConnection & { provider: IntegrationProvider };

export function isAnalyticsConnection(
  connection: IntegrationConnection,
): connection is AnalyticsConnection {
  return connection.provider !== 'bigcommerce';
}
export type IntegrationTestResult = z.infer<typeof integrationTestResultSchema>;
export type IntegrationSyncEnqueue = z.infer<typeof integrationSyncEnqueueSchema>;
export type IntegrationSyncRun = z.infer<typeof integrationSyncRunSchema>;
export type IntegrationBackfillProgress = z.infer<typeof integrationBackfillProgressSchema>;
export type IntegrationProperty = z.infer<typeof integrationPropertySchema>;
export type IntegrationPropertyMapping = z.infer<typeof integrationPropertyMappingSchema>;

export const integrationsApi = {
  list: async (options?: ApiRequestOptions) => {
    const res = await apiClient.get<IntegrationConnection[]>('/integrations', options);
    return strictValidate(integrationConnectionListSchema, res, 'integrations.list');
  },
  connectBigCommerce: async (input: BigCommerceConnectRequest, options?: ApiRequestOptions) => {
    const res = await apiClient.post<IntegrationConnection>(
      '/integrations/bigcommerce',
      input,
      options,
    );
    return strictValidate(integrationConnectionSchema, res, 'integrations.connectBigCommerce');
  },
  test: async (connectionId: string, options?: ApiRequestOptions) => {
    const res = await apiClient.post<IntegrationTestResult>(
      `/integrations/${connectionId}/test`,
      undefined,
      options,
    );
    return strictValidate(integrationTestResultSchema, res, 'integrations.test');
  },
  sync: async (
    connectionId: string,
    input?: IntegrationSyncRequest,
    options?: ApiRequestOptions,
  ) => {
    const res = await apiClient.post<IntegrationSyncEnqueue>(
      `/integrations/${connectionId}/sync`,
      input,
      options,
    );
    const run = strictValidate(integrationSyncEnqueueSchema, res, 'integrations.sync');
    startInteractiveWork(
      `/integrations/${connectionId}/run?sync_run_id=${run.sync_run_id}`,
      options,
    );
    return run;
  },
  getBackfillProgress: async (connectionId: string, options?: ApiRequestOptions) => {
    const res = await apiClient.get<IntegrationBackfillProgress>(
      `/integrations/${connectionId}/syncs/progress`,
      options,
    );
    return strictValidate(
      integrationBackfillProgressSchema,
      res,
      'integrations.getBackfillProgress',
    );
  },
  getSync: async (connectionId: string, syncId: string, options?: ApiRequestOptions) => {
    const res = await apiClient.get<IntegrationSyncRun>(
      `/integrations/${connectionId}/syncs/${syncId}`,
      options,
    );
    return strictValidate(integrationSyncRunSchema, res, 'integrations.getSync');
  },
  delete: (connectionId: string, options?: ApiRequestOptions) =>
    apiClient.delete<void>(`/integrations/${connectionId}`, options),
  discoverProperties: async (
    connectionId: string,
    projectId?: string,
    options?: ApiRequestOptions,
  ) => {
    const res = await apiClient.post<IntegrationProperty[]>(
      `/integrations/${connectionId}/properties`,
      projectId
        ? ({ project_id: projectId } satisfies IntegrationPropertyDiscoveryRequest)
        : undefined,
      options,
    );
    return strictValidate(integrationPropertyListSchema, res, 'integrations.discoverProperties');
  },
  listMappings: async (connectionId: string, options?: ApiRequestOptions) => {
    const res = await apiClient.get<IntegrationPropertyMapping[]>(
      `/integrations/${connectionId}/mappings`,
      options,
    );
    return strictValidate(integrationPropertyMappingListSchema, res, 'integrations.listMappings');
  },
  createMapping: async (
    connectionId: string,
    input: IntegrationPropertyMappingRequest,
    options?: ApiRequestOptions,
  ) => {
    const res = await apiClient.post<IntegrationPropertyMapping>(
      `/integrations/${connectionId}/mappings`,
      input,
      options,
    );
    const mapping = strictValidate(
      integrationPropertyMappingSchema,
      res,
      'integrations.createMapping',
    );
    startInteractiveWork(`/integrations/${connectionId}/run?mapping_id=${mapping.id}`, options);
    return mapping;
  },
  deleteMapping: (mappingId: string, options?: ApiRequestOptions) =>
    apiClient.delete<void>(`/integrations/mappings/${mappingId}`, options),
  /**
   * Same-origin OAuth start URL (a 302 endpoint). Used with a full-page
   * navigation (`hardNavigate`), NEVER through `apiClient` — the browser
   * follows the redirect to the provider consent screen through the
   * same-origin proxy.
   */
  oauthStartUrl: (provider: IntegrationProvider, workspaceId: string, returnTo?: string) => {
    const start = `${API_BASE_URL}/integrations/workspaces/${workspaceId}/oauth/${provider}/start`;
    return returnTo ? `${start}?${new URLSearchParams({ return_to: returnTo })}` : start;
  },
};

export const integrationsQueries = {
  connections: (workspaceId: string | null) =>
    queryOptions({
      queryKey: queryKeys.integrations.connections(workspaceId),
      queryFn: ({ signal }) => integrationsApi.list({ signal, workspaceId }),
    }),
  mappings: (workspaceId: string | null, connectionId: string) =>
    queryOptions({
      queryKey: queryKeys.integrations.mappings(workspaceId, connectionId),
      queryFn: ({ signal }) => integrationsApi.listMappings(connectionId, { signal, workspaceId }),
      staleTime: 60 * 1000,
    }),
  backfillProgress: (workspaceId: string | null, connectionId: string) =>
    queryOptions({
      queryKey: queryKeys.integrations.backfillProgress(workspaceId, connectionId),
      queryFn: ({ signal }) =>
        integrationsApi.getBackfillProgress(connectionId, { signal, workspaceId }),
    }),
  sync: (workspaceId: string | null, connectionId: string, syncId: string | null) =>
    queryOptions({
      queryKey: queryKeys.integrations.sync(workspaceId, connectionId, syncId ?? ''),
      queryFn: syncId
        ? ({ signal }) => integrationsApi.getSync(connectionId, syncId, { signal, workspaceId })
        : skipToken,
    }),
};

export const refreshIntegrations = (client: QueryClient) =>
  client.invalidateQueries({ queryKey: queryKeys.integrations.all });

export function refreshImportedReads(client: QueryClient) {
  return Promise.all(
    [
      queryKeys.integrations.all,
      queryKeys.performance.all,
      queryKeys.demand.all,
      queryKeys.aiTraffic.all,
      queryKeys.webAnalytics.all,
      queryKeys.searchIntelligence.all,
      queryKeys.commerce.all,
    ].map((queryKey) => client.invalidateQueries({ queryKey })),
  );
}

export const integrationsMutations = {
  discoverProperties: (workspaceId: string | null, connectionId: string) =>
    mutationOptions({
      mutationFn: (projectId: string | undefined) =>
        integrationsApi.discoverProperties(connectionId, projectId, { workspaceId }),
      retry: false,
    }),
  createMapping: (workspaceId: string | null, connectionId: string) =>
    mutationOptions({
      mutationFn: (input: IntegrationPropertyMappingRequest) =>
        integrationsApi.createMapping(connectionId, input, { workspaceId }),
      // oxlint-disable-next-line max-params
      onSuccess: (_mapping, _input, _result, { client }) => refreshImportedReads(client),
    }),
  deleteMapping: (workspaceId: string | null) =>
    mutationOptions({
      mutationFn: (mappingId: string) => integrationsApi.deleteMapping(mappingId, { workspaceId }),
      // oxlint-disable-next-line max-params
      onSuccess: (_data, _mappingId, _result, { client }) => refreshImportedReads(client),
    }),
  disconnect: (workspaceId: string | null) =>
    mutationOptions({
      mutationFn: (connectionId: string) => integrationsApi.delete(connectionId, { workspaceId }),
      // oxlint-disable-next-line max-params
      onSuccess: (_data, _connectionId, _result, { client }) => {
        void refreshImportedReads(client);
      },
    }),
  connectBigCommerce: (workspaceId: string | null) =>
    mutationOptions({
      mutationFn: (input: BigCommerceConnectRequest) =>
        integrationsApi.connectBigCommerce(input, { workspaceId }),
      // oxlint-disable-next-line max-params
      onSuccess: (_connection, _input, _result, { client }) => refreshIntegrations(client),
    }),
  test: (workspaceId: string | null, connectionId: string) =>
    mutationOptions({ mutationFn: () => integrationsApi.test(connectionId, { workspaceId }) }),
  sync: (workspaceId: string | null, connectionId: string) =>
    mutationOptions({
      mutationFn: (input: IntegrationSyncRequest) =>
        integrationsApi.sync(connectionId, input, { workspaceId }),
    }),
};
