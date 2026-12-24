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

import { apiClient, type ApiRequestOptions } from './client';
import { expecting, scoped } from './request';
import { noteNewestStart } from './start-request';
import { startInteractiveWork } from './interactive-work';
import { queryKeys } from './query-keys';
import type { ProjectScope } from './query-keys/scope';
import { afterMutation } from './mutation-callbacks';

const root = (projectId: string) => `/projects/${projectId}/rank-tracking`;
const RANK_POLL_MS = 5000;

const rankApi = {
  read: async (projectId: string, options?: ApiRequestOptions) => {
    const tracking = await expecting(rankTrackingSchema, 'rank.read').get(root(projectId), options);
    noteNewestStart(
      { path: `${root(projectId)}/runs`, workspaceId: options?.workspaceId },
      tracking.running ? 'running' : 'idle',
    );
    return tracking;
  },
  history: async (projectId: string, keywordId: string, options?: ApiRequestOptions) =>
    expecting(rankHistorySchema, 'rank.history').get(
      `${root(projectId)}/keywords/${keywordId}`,
      options,
    ),
  add: async (projectId: string, input: RankKeywordsAddRequest, options?: ApiRequestOptions) =>
    expecting(rankKeywordsAddedSchema, 'rank.add').post(
      `${root(projectId)}/keywords`,
      input,
      options,
    ),
  import: async (
    projectId: string,
    input: RankKeywordsImportRequest,
    options?: ApiRequestOptions,
  ) =>
    expecting(rankKeywordsAddedSchema, 'rank.import').post(
      `${root(projectId)}/keywords/import`,
      input,
      options,
    ),
  remove: (projectId: string, keywordId: string, options?: ApiRequestOptions) =>
    apiClient.delete<void>(`${root(projectId)}/keywords/${keywordId}`, options),
  run: async (projectId: string, options?: ApiRequestOptions) => {
    const run = await expecting(rankRunSchema, 'rank.run').start(
      `${root(projectId)}/runs`,
      {},
      options,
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
      onSuccess: afterMutation(({ client }) => refreshRanks(client, scope)),
    }),
  import: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (input: RankKeywordsImportRequest) =>
        rankApi.import(scope.projectId, input, scoped(scope)),
      onSuccess: afterMutation(({ client }) => refreshRanks(client, scope)),
    }),
  remove: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (keywordId: string) => rankApi.remove(scope.projectId, keywordId, scoped(scope)),
      onSuccess: afterMutation(({ client }) => refreshRanks(client, scope)),
    }),
  run: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: () => rankApi.run(scope.projectId, scoped(scope)),
      onSuccess: afterMutation(({ client }) => {
        void refreshRanks(client, scope);
        void client.invalidateQueries({ queryKey: queryKeys.runs.all });
      }),
    }),
  schedule: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (input: RankScheduleRequest) =>
        rankApi.schedule(scope.projectId, input, scoped(scope)),
      onSuccess: afterMutation(({ client }) => {
        void refreshRanks(client, scope);
        void client.invalidateQueries({ queryKey: queryKeys.runs.schedules(scope) });
      }),
    }),
};
