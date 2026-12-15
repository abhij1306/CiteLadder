import { mutationOptions, queryOptions, type QueryClient } from '@tanstack/react-query';

import { apiClient, type ApiRequestOptions } from './client';
import { queryKeys } from './query-keys';
import type { ProjectScope } from './query-keys/scope';
import { refreshSeedQueries } from './topics';
import {
  brandFactImportResultSchema,
  brandFactListSchema,
  brandFactSchema,
  factCheckPromptListSchema,
} from '@citeladder/contracts/fact-checking';
import { commandCenterSchema } from '@citeladder/contracts/opportunities';
import { brandProfileSchema, businessMapSchema } from '@citeladder/contracts/project';
import type {
  BrandFactCreateRequest,
  BrandFactImportRequest,
  BrandFactUpdateRequest,
  BrandProfileUpdateRequest,
  BusinessMapUpdateRequest,
} from '@citeladder/contracts/project-requests';
import type { FactCheckPromptsRequest } from '@citeladder/contracts/prompt-requests';
import { strictValidate } from '@citeladder/contracts/validation';
import type { BrandProfile, BusinessMap, CommandCenter } from '@citeladder/contracts';
import { afterMutation, afterSettled } from './mutation-callbacks';

type BrandFactUpdate = Readonly<{
  projectId: string;
  factId: string;
  input: BrandFactUpdateRequest;
}>;

export const projectKnowledgeApi = {
  getCommandCenter: async (projectId: string, options?: ApiRequestOptions) => {
    const res = await apiClient.get<CommandCenter>(
      `/projects/${projectId}/command-center`,
      options,
    );
    return strictValidate(commandCenterSchema, res, 'projects.getCommandCenter');
  },
  getBrandProfile: async (projectId: string, options?: ApiRequestOptions) => {
    const res = await apiClient.get<BrandProfile>(`/projects/${projectId}/brand-profile`, options);
    return strictValidate(brandProfileSchema, res, 'projects.getBrandProfile');
  },
  updateBrandProfile: async (
    projectId: string,
    input: BrandProfileUpdateRequest,
    options?: ApiRequestOptions,
  ) => {
    const res = await apiClient.put<BrandProfile>(
      `/projects/${projectId}/brand-profile`,
      input,
      options,
    );
    return strictValidate(brandProfileSchema, res, 'projects.updateBrandProfile');
  },
  getBrandFacts: async (projectId: string, options?: ApiRequestOptions) => {
    const res = await apiClient.get(`/projects/${projectId}/brand-facts`, options);
    return strictValidate(brandFactListSchema, res, 'projects.getBrandFacts');
  },
  createBrandFact: async (
    projectId: string,
    input: BrandFactCreateRequest,
    options?: ApiRequestOptions,
  ) => {
    const res = await apiClient.post(`/projects/${projectId}/brand-facts`, input, options);
    return strictValidate(brandFactSchema, res, 'projects.createBrandFact');
  },
  updateBrandFact: async (
    { projectId, factId, input }: BrandFactUpdate,
    options?: ApiRequestOptions,
  ) => {
    const res = await apiClient.patch(
      `/projects/${projectId}/brand-facts/${factId}`,
      input,
      options,
    );
    return strictValidate(brandFactSchema, res, 'projects.updateBrandFact');
  },
  getFactCheckPrompts: async (projectId: string, options?: ApiRequestOptions) => {
    const res = await apiClient.get(`/projects/${projectId}/fact-check/prompts`, options);
    return strictValidate(factCheckPromptListSchema, res, 'projects.getFactCheckPrompts');
  },
  setFactCheckPrompts: async (
    projectId: string,
    input: FactCheckPromptsRequest,
    options?: ApiRequestOptions,
  ) => {
    const res = await apiClient.put(`/projects/${projectId}/fact-check/prompts`, input, options);
    return strictValidate(factCheckPromptListSchema, res, 'projects.setFactCheckPrompts');
  },
  importBrandFacts: async (
    projectId: string,
    input: BrandFactImportRequest,
    options?: ApiRequestOptions,
  ) => {
    const res = await apiClient.post(`/projects/${projectId}/brand-facts/import`, input, options);
    return strictValidate(brandFactImportResultSchema, res, 'projects.importBrandFacts');
  },
  getBusinessMap: async (projectId: string, options?: ApiRequestOptions) => {
    const res = await apiClient.get<BusinessMap>(`/projects/${projectId}/business-map`, options);
    return strictValidate(businessMapSchema, res, 'projects.getBusinessMap');
  },
  updateBusinessMap: async (
    projectId: string,
    input: BusinessMapUpdateRequest,
    options?: ApiRequestOptions,
  ) => {
    const res = await apiClient.put<BusinessMap>(
      `/projects/${projectId}/business-map`,
      input,
      options,
    );
    return strictValidate(businessMapSchema, res, 'projects.updateBusinessMap');
  },
};

const scoped = (scope: ProjectScope, signal?: AbortSignal) => ({
  signal,
  workspaceId: scope.workspaceId,
});

export const projectKnowledgeQueries = {
  commandCenter: (scope: ProjectScope) =>
    queryOptions({
      queryKey: queryKeys.projects.commandCenter(scope),
      queryFn: ({ signal }) =>
        projectKnowledgeApi.getCommandCenter(scope.projectId, scoped(scope, signal)),
    }),
  brandProfile: (scope: ProjectScope) =>
    queryOptions({
      queryKey: queryKeys.projects.brandProfile(scope),
      queryFn: ({ signal }) =>
        projectKnowledgeApi.getBrandProfile(scope.projectId, scoped(scope, signal)),
    }),
  businessMap: (scope: ProjectScope) =>
    queryOptions({
      queryKey: queryKeys.projects.businessMap(scope),
      queryFn: ({ signal }) =>
        projectKnowledgeApi.getBusinessMap(scope.projectId, scoped(scope, signal)),
    }),
  brandFacts: (scope: ProjectScope) =>
    queryOptions({
      queryKey: queryKeys.projects.brandFacts(scope),
      queryFn: ({ signal }) =>
        projectKnowledgeApi.getBrandFacts(scope.projectId, scoped(scope, signal)),
    }),
  factCheckPrompts: (scope: ProjectScope) =>
    queryOptions({
      queryKey: queryKeys.projects.factCheckPrompts(scope),
      queryFn: ({ signal }) =>
        projectKnowledgeApi.getFactCheckPrompts(scope.projectId, scoped(scope, signal)),
    }),
};

function profileSaved(client: QueryClient, scope: ProjectScope, profile: BrandProfile) {
  client.setQueryData(queryKeys.projects.brandProfile(scope), profile);
  void client.invalidateQueries({
    queryKey: queryKeys.projects.resource(scope.projectId, 'command-center'),
  });
}

const refreshBrandFacts = (client: QueryClient, projectId: string) =>
  client.invalidateQueries({ queryKey: queryKeys.projects.resource(projectId, 'brand-facts') });

type BusinessUpdate = Readonly<{
  profile: BrandProfileUpdateRequest | null;
  map: BusinessMapUpdateRequest | null;
}>;

export const projectKnowledgeMutations = {
  createBrandFact: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (input: BrandFactCreateRequest) =>
        projectKnowledgeApi.createBrandFact(scope.projectId, input, scoped(scope)),
      onSuccess: afterMutation(({ client }) => refreshBrandFacts(client, scope.projectId)),
    }),
  importBrandFacts: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (input: BrandFactImportRequest) =>
        projectKnowledgeApi.importBrandFacts(scope.projectId, input, scoped(scope)),
      onSuccess: afterMutation(({ client }) => refreshBrandFacts(client, scope.projectId)),
    }),
  setFactCheckPrompts: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (input: FactCheckPromptsRequest) =>
        projectKnowledgeApi.setFactCheckPrompts(scope.projectId, input, scoped(scope)),
      onSuccess: afterMutation(({ client, data: list }) =>
        client.setQueryData(queryKeys.projects.factCheckPrompts(scope), list),
      ),
    }),
  updateBrandFact: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: ({ factId, input }: Omit<BrandFactUpdate, 'projectId'>) =>
        projectKnowledgeApi.updateBrandFact(
          { projectId: scope.projectId, factId, input },
          scoped(scope),
        ),
      onSettled: afterSettled(({ client }) => refreshBrandFacts(client, scope.projectId)),
    }),
  updateBrandProfile: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (input: BrandProfileUpdateRequest) =>
        projectKnowledgeApi.updateBrandProfile(scope.projectId, input, scoped(scope)),
      onSuccess: afterMutation(({ client, data: profile }) => {
        profileSaved(client, scope, profile);
        void refreshSeedQueries(client, scope.projectId);
      }),
    }),
  saveBusiness: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: async ({ profile, map }: BusinessUpdate, { client }) => {
        if (profile) {
          const next = await projectKnowledgeApi.updateBrandProfile(
            scope.projectId,
            profile,
            scoped(scope),
          );
          profileSaved(client, scope, next);
        }
        if (map) {
          const next = await projectKnowledgeApi.updateBusinessMap(
            scope.projectId,
            map,
            scoped(scope),
          );
          client.setQueryData(queryKeys.projects.businessMap(scope), next);
        }
      },
      onSuccess: afterMutation<void, BusinessUpdate>(({ client }) =>
        refreshSeedQueries(client, scope.projectId),
      ),
    }),
};
