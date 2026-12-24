import { mutationOptions, queryOptions, type QueryClient } from '@tanstack/react-query';
import { z } from 'zod';

import { getBootstrapReadTimeoutMs } from '@/lib/config/operational';
import { apiClient, type ApiRequestOptions } from './client';
import { expecting, scoped } from './request';
import { queryKeys } from './query-keys';
import type { ProjectScope } from './query-keys/scope';
import { projectSchema, projectSummarySchema } from '@citeladder/contracts/project';
import type {
  ProjectCreateRequest,
  ProjectUpdateRequest,
} from '@citeladder/contracts/project-requests';
import { projectMarketSchema, type ProjectMarketCreate } from '@citeladder/contracts/markets';
import { afterMutation } from './mutation-callbacks';

const projectSummaryListSchema = z.array(projectSummarySchema);
const projectMarketListSchema = z.array(projectMarketSchema);

export const projectsApi = {
  listProjects: async (options?: ApiRequestOptions) =>
    expecting(projectSummaryListSchema, 'projects.listProjects').get('/projects', options),
  getProject: async (projectId: string, options?: ApiRequestOptions) =>
    expecting(projectSchema, 'projects.getProject').get(`/projects/${projectId}`, options),
  downloadOverviewReport: (projectId: string, options?: ApiRequestOptions) =>
    apiClient.getBlob(`/projects/${projectId}/overview/report.pdf`, options),
  createProject: async (input: ProjectCreateRequest, options?: ApiRequestOptions) =>
    expecting(projectSchema, 'projects.createProject').post('/projects', input, options),
  updateProject: async (
    projectId: string,
    input: ProjectUpdateRequest,
    options?: ApiRequestOptions,
  ) =>
    expecting(projectSchema, 'projects.updateProject').patch(
      `/projects/${projectId}`,
      input,
      options,
    ),
  deleteProject: (projectId: string, options?: ApiRequestOptions) =>
    apiClient.delete<void>(`/projects/${projectId}`, options),
  listMarkets: async (projectId: string, options?: ApiRequestOptions) =>
    expecting(projectMarketListSchema, 'projects.listMarkets').get(
      `/projects/${projectId}/markets`,
      options,
    ),
  addMarket: async (projectId: string, input: ProjectMarketCreate, options?: ApiRequestOptions) =>
    expecting(projectMarketListSchema, 'projects.addMarket').post(
      `/projects/${projectId}/markets`,
      input,
      options,
    ),
  deleteMarket: (projectId: string, marketId: string, options?: ApiRequestOptions) =>
    apiClient.delete<void>(`/projects/${projectId}/markets/${marketId}`, options),
  refreshProjectLogos: async (projectId: string, options?: ApiRequestOptions) =>
    expecting(projectSchema, 'projects.refreshProjectLogos').post(
      `/projects/${projectId}/logos/refresh`,
      {},
      options,
    ),
};

export const projectQueries = {
  markets: (scope: ProjectScope) =>
    queryOptions({
      queryKey: queryKeys.projects.markets(scope),
      queryFn: ({ signal }) => projectsApi.listMarkets(scope.projectId, scoped(scope, signal)),
    }),
  list: (workspaceId: string) =>
    queryOptions({
      queryKey: queryKeys.projects.summaries(workspaceId),
      queryFn: ({ signal }) =>
        projectsApi.listProjects({
          signal,
          workspaceId,
          timeoutMs: getBootstrapReadTimeoutMs(),
        }),
    }),
  detail: (projectId: string) =>
    queryOptions({
      queryKey: queryKeys.projects.detail(projectId),
      queryFn: ({ signal }) =>
        projectsApi.getProject(projectId, {
          signal,
          workspaceId: null,
          timeoutMs: getBootstrapReadTimeoutMs(),
        }),
    }),
};

export function retryProjectShell(client: QueryClient) {
  return Promise.all([
    client.refetchQueries({ queryKey: queryKeys.workspaces.list() }),
    client.refetchQueries({ queryKey: queryKeys.projects.all }),
  ]);
}

/**
 * A workspace's project list after a project was created in it. A list read
 * already in flight predates the project, so it is dropped rather than joined.
 */
export async function refreshAfterProjectCreated(client: QueryClient, workspaceId: string) {
  const listKey = queryKeys.projects.summaries(workspaceId);
  await client.cancelQueries({ queryKey: listKey });
  void client.invalidateQueries({ queryKey: listKey });
}

export function refreshBrandLogos(client: QueryClient, projectId: string, workspaceId: string) {
  void projectsApi
    .refreshProjectLogos(projectId, { workspaceId })
    .then((project) => {
      if (!project.brand.logo_url) return;
      return Promise.all([
        client.invalidateQueries({ queryKey: queryKeys.projects.summaries(workspaceId) }),
        client.invalidateQueries({ queryKey: queryKeys.projects.detail(projectId) }),
      ]);
    })
    .catch(() => undefined);
}

type WorkspaceProjectScope = ProjectScope & Readonly<{ workspaceId: string }>;
export const projectMutations = {
  update: (scope: WorkspaceProjectScope) =>
    mutationOptions({
      mutationFn: (input: ProjectUpdateRequest) =>
        projectsApi.updateProject(scope.projectId, input, scoped(scope)),
      onSuccess: afterMutation(async ({ client }) => {
        refreshBrandLogos(client, scope.projectId, scope.workspaceId);
        await client.invalidateQueries({ queryKey: queryKeys.projects.all });
      }),
    }),
  remove: (workspaceId: string | null) =>
    mutationOptions({
      mutationFn: async (projectId: string, { client }) => {
        await projectsApi.deleteProject(projectId, { workspaceId });
        await client.invalidateQueries({ queryKey: queryKeys.projects.all });
        return client.fetchQuery(projectQueries.list(String(workspaceId)));
      },
    }),
  addMarket: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (input: ProjectMarketCreate) =>
        projectsApi.addMarket(scope.projectId, input, scoped(scope)),
      onSuccess: afterMutation(({ client, data: list }) =>
        client.setQueryData(queryKeys.projects.markets(scope), list),
      ),
    }),
  removeMarket: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (marketId: string) =>
        projectsApi.deleteMarket(scope.projectId, marketId, scoped(scope)),
      onSuccess: afterMutation(({ client }) => {
        void client.invalidateQueries({
          queryKey: queryKeys.projects.resource(scope.projectId, 'markets'),
        });
        void client.invalidateQueries({ queryKey: queryKeys.runs.all });
      }),
    }),
};
