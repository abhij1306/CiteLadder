import { mutationOptions, queryOptions, type QueryClient } from '@tanstack/react-query';

import {
  apiKeyCreatedSchema,
  apiKeyListSchema,
  apiKeySchema,
  type ApiKeyCreate,
} from '@citeladder/contracts/api-keys';

import { apiClient } from './client';
import { expecting } from './request';
import { queryKeys } from './query-keys';
import { afterMutation, afterMutationError } from './mutation-callbacks';

export const apiKeysApi = {
  list: async (workspaceId: string, signal?: AbortSignal) =>
    expecting(apiKeyListSchema, 'api-keys.list').get('/api-keys', { workspaceId, signal }),
  create: async (workspaceId: string, input: ApiKeyCreate) =>
    expecting(apiKeyCreatedSchema, 'api-keys.create').post('/api-keys', input, { workspaceId }),
  revoke: async (workspaceId: string, keyId: string) =>
    expecting(apiKeySchema, 'api-keys.revoke').post(
      `/api-keys/${keyId}/revoke`,
      {},
      { workspaceId },
    ),
  remove: (workspaceId: string, keyId: string) =>
    apiClient.delete<void>(`/api-keys/${keyId}`, { workspaceId }),
};

export const apiKeyQueries = {
  list: (workspaceId: string) =>
    queryOptions({
      queryKey: queryKeys.apiKeys.list(workspaceId),
      queryFn: ({ signal }) => apiKeysApi.list(workspaceId, signal),
    }),
};

const refreshApiKeys = (client: QueryClient) => {
  void client.invalidateQueries({ queryKey: queryKeys.apiKeys.all });
};

export const apiKeyMutations = {
  create: (workspaceId: string) =>
    mutationOptions({
      mutationFn: (input: ApiKeyCreate) => apiKeysApi.create(workspaceId, input),
      onSuccess: afterMutation(({ client }) => refreshApiKeys(client)),
      onError: afterMutationError(({ client }) => void refreshApiKeys(client)),
    }),
  revoke: (workspaceId: string) =>
    mutationOptions({
      mutationFn: (keyId: string) => apiKeysApi.revoke(workspaceId, keyId),
      onSuccess: afterMutation(({ client }) => refreshApiKeys(client)),
    }),
  remove: (workspaceId: string) =>
    mutationOptions({
      mutationFn: (keyId: string) => apiKeysApi.remove(workspaceId, keyId),
      onSuccess: afterMutation(({ client }) => refreshApiKeys(client)),
    }),
};
