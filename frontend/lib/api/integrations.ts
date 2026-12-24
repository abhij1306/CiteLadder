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
import { expecting } from './request';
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
import { afterMutation } from './mutation-callbacks';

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
  list: async (options?: ApiRequestOptions) =>
    expecting(integrationConnectionListSchema, 'integrations.list').get('/integrations', options),
  connectBigCommerce: async (input: BigCommerceConnectRequest, options?: ApiRequestOptions) =>
    expecting(integrationConnectionSchema, 'integrations.connectBigCommerce').post(
      '/integrations/bigcommerce',
      input,
      options,
    ),
  test: async (connectionId: string, options?: ApiRequestOptions) =>
    expecting(integrationTestResultSchema, 'integrations.test').post(
      `/integrations/${connectionId}/test`,
      undefined,
      options,
    ),
  sync: async (
    connectionId: string,
    input?: IntegrationSyncRequest,
    options?: ApiRequestOptions,
  ) => {
    const run = await expecting(integrationSyncEnqueueSchema, 'integrations.sync').post(
      `/integrations/${connectionId}/sync`,
      input,
      options,
    );
    startInteractiveWork(
      `/integrations/${connectionId}/run?sync_run_id=${run.sync_run_id}`,
      options,
    );
    return run;
  },
  getBackfillProgress: async (connectionId: string, options?: ApiRequestOptions) =>
    expecting(integrationBackfillProgressSchema, 'integrations.getBackfillProgress').get(
      `/integrations/${connectionId}/syncs/progress`,
      options,
    ),
  getSync: async (connectionId: string, syncId: string, options?: ApiRequestOptions) =>
    expecting(integrationSyncRunSchema, 'integrations.getSync').get(
      `/integrations/${connectionId}/syncs/${syncId}`,
      options,
    ),
  delete: (connectionId: string, options?: ApiRequestOptions) =>
    apiClient.delete<void>(`/integrations/${connectionId}`, options),
  discoverProperties: async (
    connectionId: string,
    projectId?: string,
    options?: ApiRequestOptions,
  ) =>
    expecting(integrationPropertyListSchema, 'integrations.discoverProperties').post(
      `/integrations/${connectionId}/properties`,
      projectId
        ? ({ project_id: projectId } satisfies IntegrationPropertyDiscoveryRequest)
        : undefined,
      options,
    ),
  listMappings: async (connectionId: string, options?: ApiRequestOptions) =>
    expecting(integrationPropertyMappingListSchema, 'integrations.listMappings').get(
      `/integrations/${connectionId}/mappings`,
      options,
    ),
  createMapping: async (
    connectionId: string,
    input: IntegrationPropertyMappingRequest,
    options?: ApiRequestOptions,
  ) => {
    const mapping = await expecting(
      integrationPropertyMappingSchema,
      'integrations.createMapping',
    ).post(`/integrations/${connectionId}/mappings`, input, options);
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
      onSuccess: afterMutation(({ client }) => refreshImportedReads(client)),
    }),
  deleteMapping: (workspaceId: string | null) =>
    mutationOptions({
      mutationFn: (mappingId: string) => integrationsApi.deleteMapping(mappingId, { workspaceId }),
      onSuccess: afterMutation(({ client }) => refreshImportedReads(client)),
    }),
  disconnect: (workspaceId: string | null) =>
    mutationOptions({
      mutationFn: (connectionId: string) => integrationsApi.delete(connectionId, { workspaceId }),
      onSuccess: afterMutation(({ client }) => {
        void refreshImportedReads(client);
      }),
    }),
  connectBigCommerce: (workspaceId: string | null) =>
    mutationOptions({
      mutationFn: (input: BigCommerceConnectRequest) =>
        integrationsApi.connectBigCommerce(input, { workspaceId }),
      onSuccess: afterMutation(({ client }) => refreshIntegrations(client)),
    }),
  test: (workspaceId: string | null, connectionId: string) =>
    mutationOptions({ mutationFn: () => integrationsApi.test(connectionId, { workspaceId }) }),
  sync: (workspaceId: string | null, connectionId: string) =>
    mutationOptions({
      mutationFn: (input: IntegrationSyncRequest) =>
        integrationsApi.sync(connectionId, input, { workspaceId }),
    }),
};
