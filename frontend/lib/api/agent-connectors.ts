import { mutationOptions, queryOptions } from '@tanstack/react-query';

import { agentConnectorListSchema } from '@citeladder/contracts/agent-connectors';
import { strictValidate } from '@citeladder/contracts/validation';
import { API_BASE_URL } from '@/lib/config/operational';
import { apiClient } from './client';
import { queryKeys } from './query-keys';
import { afterMutation } from './mutation-callbacks';

const base = '/agent/connectors';
const member = (workspaceId: string, connectorId: string) =>
  `${base}/workspaces/${workspaceId}/${connectorId}`;

export const agentConnectorsApi = {
  list: async (workspaceId: string | null, signal?: AbortSignal) =>
    strictValidate(
      agentConnectorListSchema,
      await apiClient.get<unknown>(base, { workspaceId, signal }),
      'agent.connectors',
    ).items,
  enable: (workspaceId: string, connectorId: string) =>
    apiClient.put<void>(`${member(workspaceId, connectorId)}/enablement`, null, { workspaceId }),
  disable: (workspaceId: string, connectorId: string) =>
    apiClient.delete<void>(`${member(workspaceId, connectorId)}/enablement`, { workspaceId }),
  disconnect: (workspaceId: string, connectorId: string) =>
    apiClient.delete<void>(`${member(workspaceId, connectorId)}/connection`, { workspaceId }),
  revokeAllow: (workspaceId: string, connectorId: string, tool: string) =>
    apiClient.delete<void>(
      `${member(workspaceId, connectorId)}/allows/${encodeURIComponent(tool)}`,
      { workspaceId },
    ),
  connectUrl: (
    workspaceId: string,
    connectorId: string,
    returnTo = `/settings?${new URLSearchParams({ tab: 'connectors', workspace: workspaceId })}`,
  ) =>
    `${API_BASE_URL}${member(workspaceId, connectorId)}/connect?${new URLSearchParams({
      return_to: returnTo,
    })}`,
};

export const agentConnectorQueries = {
  list: (workspaceId: string | null) =>
    queryOptions({
      queryKey: queryKeys.agentConnectors.list(workspaceId),
      queryFn: ({ signal }) => agentConnectorsApi.list(workspaceId, signal),
    }),
};

const refreshing = <Input>(run: (input: Input) => Promise<void>) =>
  mutationOptions({
    mutationFn: run,
    onSuccess: afterMutation(({ client }) => {
      void client.invalidateQueries({ queryKey: queryKeys.agentConnectors.all });
    }),
  });

export const agentConnectorMutations = {
  enable: (workspaceId: string) =>
    refreshing((connectorId: string) => agentConnectorsApi.enable(workspaceId, connectorId)),
  disable: (workspaceId: string) =>
    refreshing((connectorId: string) => agentConnectorsApi.disable(workspaceId, connectorId)),
  disconnect: (workspaceId: string) =>
    refreshing((connectorId: string) => agentConnectorsApi.disconnect(workspaceId, connectorId)),
  revokeAllow: (workspaceId: string) =>
    refreshing(({ connectorId, tool }: { connectorId: string; tool: string }) =>
      agentConnectorsApi.revokeAllow(workspaceId, connectorId, tool),
    ),
};
