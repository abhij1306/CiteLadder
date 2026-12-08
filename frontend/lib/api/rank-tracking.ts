import { mutationOptions, queryOptions, type QueryClient } from '@tanstack/react-query';

import {
  rankHistorySchema,
  rankKeywordsAddedSchema,
  rankRunSchema,
  rankTrackingSchema,
  type RankKeywordsAddRequest,
  type RankKeywordsImportRequest,
  type RankScheduleRequest,
} from '@citeladder/contracts/rank-tracking';
import { strictValidate } from '@citeladder/contracts/validation';

import { apiClient, type ApiRequestOptions } from './client';
import { startInteractiveWork } from './interactive-work';
import { queryKeys } from './query-keys';
import type { ProjectScope } from './query-keys/scope';

const root = (projectId: string) => `/projects/${projectId}/rank-tracking`;
const scoped = (scope: ProjectScope) => ({ workspaceId: scope.workspaceId });
const RANK_POLL_MS = 5000;

const rankApi = {
  read: async (projectId: string, options?: ApiRequestOptions) =>
    strictValidate(rankTrackingSchema, await apiClient.get(root(projectId), options), 'rank.read'),
  history: async (projectId: string, keywordId: string, options?: ApiRequestOptions) =>
    strictValidate(
      rankHistorySchema,
      await apiClient.get(`${root(projectId)}/keywords/${keywordId}`, options),
      'rank.history',
    ),
  add: async (projectId: string, input: RankKeywordsAddRequest, options?: ApiRequestOptions) =>
    strictValidate(
      rankKeywordsAddedSchema,
      await apiClient.post(`${root(projectId)}/keywords`, input, options),
      'rank.add',
    ),
  import: async (
    projectId: string,
    input: RankKeywordsImportRequest,
    options?: ApiRequestOptions,
  ) =>
    strictValidate(
      rankKeywordsAddedSchema,
      await apiClient.post(`${root(projectId)}/keywords/import`, input, options),
      'rank.import',
    ),
  remove: (projectId: string, keywordId: string, options?: ApiRequestOptions) =>
    apiClient.delete<void>(`${root(projectId)}/keywords/${keywordId}`, options),
  run: async (projectId: string, options?: ApiRequestOptions) => {
    const run = strictValidate(
      rankRunSchema,
      await apiClient.post(`${root(projectId)}/runs`, {}, options),
      'rank.run',
    );
    for (const auditId of run.audit_ids) startInteractiveWork(`/audits/${auditId}/run`, options);
    return run;
  },
  schedule: (projectId: string, input: RankScheduleRequest, options?: ApiRequestOptions) =>
    apiClient.put<null>(`${root(projectId)}/schedule`, input, options),
};

export const rankQueries = {
  read: (scope: ProjectScope) =>
    queryOptions({
      queryKey: queryKeys.projects.rankTracking(scope),
      queryFn: ({ signal }) => rankApi.read(scope.projectId, { signal, ...scoped(scope) }),
      refetchInterval: (query) => (query.state.data?.running ? RANK_POLL_MS : false),
    }),
  history: (scope: ProjectScope, keywordId: string, version: string) =>
    queryOptions({
      queryKey: [...queryKeys.projects.rankHistory(scope, keywordId), version],
      queryFn: ({ signal }) =>
        rankApi.history(scope.projectId, keywordId, { signal, ...scoped(scope) }),
    }),
};

function refreshRanks(client: QueryClient, scope: ProjectScope) {
  return client.invalidateQueries({ queryKey: queryKeys.projects.rankTracking(scope) });
}

export const rankMutations = {
  add: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (input: RankKeywordsAddRequest) =>
        rankApi.add(scope.projectId, input, scoped(scope)),
      // oxlint-disable-next-line max-params
      onSuccess: (_added, _input, _result, { client }) => refreshRanks(client, scope),
    }),
  import: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (input: RankKeywordsImportRequest) =>
        rankApi.import(scope.projectId, input, scoped(scope)),
      // oxlint-disable-next-line max-params
      onSuccess: (_added, _input, _result, { client }) => refreshRanks(client, scope),
    }),
  remove: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (keywordId: string) => rankApi.remove(scope.projectId, keywordId, scoped(scope)),
      // oxlint-disable-next-line max-params
      onSuccess: (_data, _input, _result, { client }) => refreshRanks(client, scope),
    }),
  run: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: () => rankApi.run(scope.projectId, scoped(scope)),
      // oxlint-disable-next-line max-params
      onSuccess: (_run, _input, _result, { client }) => {
        void refreshRanks(client, scope);
        void client.invalidateQueries({ queryKey: queryKeys.runs.all });
      },
    }),
  schedule: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (input: RankScheduleRequest) =>
        rankApi.schedule(scope.projectId, input, scoped(scope)),
      // oxlint-disable-next-line max-params
      onSuccess: (_data, _input, _result, { client }) => {
        void refreshRanks(client, scope);
        void client.invalidateQueries({ queryKey: queryKeys.runs.schedules(scope) });
      },
    }),
};
