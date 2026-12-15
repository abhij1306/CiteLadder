import { mutationOptions, queryOptions } from '@tanstack/react-query';

import {
  alertSettingsSchema,
  alertWebhookSchema,
  type AlertSettingsRequest,
} from '@citeladder/contracts/alerts';
import { strictValidate } from '@citeladder/contracts/validation';

import { apiClient } from './client';
import { queryKeys } from './query-keys';
import { afterMutation } from './mutation-callbacks';

const settingsPath = (projectId: string) => `/projects/${projectId}/alerts/settings`;
const WEBHOOK_PATH = '/alerts/slack-webhook';

const alertsApi = {
  settings: async (projectId: string, signal?: AbortSignal) =>
    strictValidate(
      alertSettingsSchema,
      await apiClient.get(settingsPath(projectId), { signal }),
      'alerts.settings',
    ),
  save: async (projectId: string, request: AlertSettingsRequest) =>
    strictValidate(
      alertSettingsSchema,
      await apiClient.put(settingsPath(projectId), request),
      'alerts.settings',
    ),
  saveWebhook: async (workspaceId: string, url: string) =>
    strictValidate(
      alertWebhookSchema,
      await apiClient.put(WEBHOOK_PATH, { url }, { workspaceId }),
      'alerts.webhook',
    ),
  removeWebhook: (workspaceId: string) => apiClient.delete<void>(WEBHOOK_PATH, { workspaceId }),
};

export const alertQueries = {
  settings: (projectId: string) =>
    queryOptions({
      queryKey: queryKeys.alerts.settings(projectId),
      queryFn: ({ signal }) => alertsApi.settings(projectId, signal),
    }),
};

export const alertMutations = {
  save: (projectId: string) =>
    mutationOptions({
      mutationFn: (request: AlertSettingsRequest) => alertsApi.save(projectId, request),
      onSuccess: afterMutation(({ client, data: settings }) => {
        client.setQueryData(queryKeys.alerts.settings(projectId), settings);
      }),
    }),
  saveWebhook: (workspaceId: string) =>
    mutationOptions({
      mutationFn: (url: string) => alertsApi.saveWebhook(workspaceId, url),
      onSuccess: afterMutation(({ client }) => {
        void client.invalidateQueries({ queryKey: queryKeys.alerts.all });
      }),
    }),
  removeWebhook: (workspaceId: string) =>
    mutationOptions({
      mutationFn: () => alertsApi.removeWebhook(workspaceId),
      onSuccess: afterMutation(({ client }) => {
        void client.invalidateQueries({ queryKey: queryKeys.alerts.all });
      }),
    }),
};
