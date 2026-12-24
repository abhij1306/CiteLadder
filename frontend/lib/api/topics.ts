import { mutationOptions, queryOptions, type QueryClient } from '@tanstack/react-query';
import { z } from 'zod';

import { PROMPT_GENERATION_REQUEST_TIMEOUT_MS } from '@/lib/config/operational';

import { apiClient, type ApiRequestOptions } from './client';
import { expecting, scoped } from './request';
import { refreshPromptLibrary } from './prompts';
import { queryKeys } from './query-keys';
import type { ProjectScope } from './query-keys/scope';
import {
  seedQueriesResponseSchema,
  topicPreviewResponseSchema,
  topicSchema,
} from '@citeladder/contracts/project';
import type {
  TopicConfirmRequest,
  TopicCreateRequest,
  TopicUpdateRequest,
} from '@citeladder/contracts/prompt-requests';
import type { Topic } from '@citeladder/contracts';
import { afterMutation } from './mutation-callbacks';

const topicListSchema = z.array(topicSchema);

const topicsApi = {
  list: async (projectId: string, options?: ApiRequestOptions) =>
    expecting(topicListSchema, 'topics.list').get(`/projects/${projectId}/topics`, options),
  create: async (projectId: string, input: TopicCreateRequest, options?: ApiRequestOptions) =>
    expecting(topicSchema, 'topics.create').post(`/projects/${projectId}/topics`, input, options),
  update: async (topicId: string, input: TopicUpdateRequest, options?: ApiRequestOptions) =>
    expecting(topicSchema, 'topics.update').patch(`/topics/${topicId}`, input, options),
  remove: (topicId: string, options?: ApiRequestOptions) =>
    apiClient.delete<void>(`/topics/${topicId}`, options),
  preview: async (projectId: string, options?: ApiRequestOptions) =>
    expecting(topicPreviewResponseSchema, 'topics.preview').post(
      `/projects/${projectId}/topics/preview`,
      undefined,
      { timeoutMs: PROMPT_GENERATION_REQUEST_TIMEOUT_MS, ...options },
    ),
  confirm: async (projectId: string, input: TopicConfirmRequest, options?: ApiRequestOptions) =>
    expecting(topicListSchema, 'topics.confirm').post(
      `/projects/${projectId}/topics/confirm`,
      input,
      options,
    ),
  seedQueries: async (projectId: string, options?: ApiRequestOptions) =>
    expecting(seedQueriesResponseSchema, 'topics.seedQueries').get(
      `/projects/${projectId}/seed-queries`,
      options,
    ),
};

export const topicsQueries = {
  list: (scope: ProjectScope) =>
    queryOptions({
      queryKey: queryKeys.topics.list(scope),
      queryFn: ({ signal }) => topicsApi.list(scope.projectId, { signal, ...scoped(scope) }),
    }),
  seedQueries: (scope: ProjectScope) =>
    queryOptions({
      queryKey: queryKeys.topics.seedQueries(scope),
      queryFn: ({ signal }) => topicsApi.seedQueries(scope.projectId, { signal, ...scoped(scope) }),
    }),
};

export function refreshSeedQueries(client: QueryClient, projectId: string) {
  return client.invalidateQueries({ queryKey: queryKeys.topics.project(projectId) });
}

export const topicsMutations = {
  create: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (input: TopicCreateRequest) =>
        topicsApi.create(scope.projectId, input, scoped(scope)),
      onSuccess: afterMutation(({ client }) => refreshPromptLibrary(client, scope.projectId)),
    }),
  rename: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: ({ topic, name }: { topic: Topic; name: string }) =>
        topicsApi.update(topic.id, { name }, scoped(scope)),
      onSuccess: afterMutation(({ client }) => refreshPromptLibrary(client, scope.projectId)),
    }),
  remove: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (topic: Topic) => topicsApi.remove(topic.id, scoped(scope)),
      onSuccess: afterMutation(({ client }) => refreshPromptLibrary(client, scope.projectId)),
    }),
  preview: (scope: ProjectScope) =>
    mutationOptions({ mutationFn: () => topicsApi.preview(scope.projectId, scoped(scope)) }),
  confirm: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (plan: TopicConfirmRequest) =>
        topicsApi.confirm(scope.projectId, plan, scoped(scope)),
      onSuccess: afterMutation(({ client }) => refreshPromptLibrary(client, scope.projectId)),
    }),
};
