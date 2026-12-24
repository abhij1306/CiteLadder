import { mutationOptions, queryOptions, type QueryClient } from '@tanstack/react-query';

import { type ApiRequestOptions } from './client';
import { expecting, scoped } from './request';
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
import type { BrandProfile } from '@citeladder/contracts';
import { afterMutation, afterSettled } from './mutation-callbacks';

type BrandFactUpdate = Readonly<{
  projectId: string;
  factId: string;
  input: BrandFactUpdateRequest;
}>;

export const projectKnowledgeApi = {
  getCommandCenter: async (projectId: string, options?: ApiRequestOptions) =>
    expecting(commandCenterSchema, 'projects.getCommandCenter').get(
      `/projects/${projectId}/command-center`,
      options,
    ),
  getBrandProfile: async (projectId: string, options?: ApiRequestOptions) =>
    expecting(brandProfileSchema, 'projects.getBrandProfile').get(
      `/projects/${projectId}/brand-profile`,
      options,
    ),
  updateBrandProfile: async (
    projectId: string,
    input: BrandProfileUpdateRequest,
    options?: ApiRequestOptions,
  ) =>
    expecting(brandProfileSchema, 'projects.updateBrandProfile').put(
      `/projects/${projectId}/brand-profile`,
      input,
      options,
    ),
  getBrandFacts: async (projectId: string, options?: ApiRequestOptions) =>
    expecting(brandFactListSchema, 'projects.getBrandFacts').get(
      `/projects/${projectId}/brand-facts`,
      options,
    ),
  createBrandFact: async (
    projectId: string,
    input: BrandFactCreateRequest,
    options?: ApiRequestOptions,
  ) =>
    expecting(brandFactSchema, 'projects.createBrandFact').post(
      `/projects/${projectId}/brand-facts`,
      input,
      options,
    ),
  updateBrandFact: async (
    { projectId, factId, input }: BrandFactUpdate,
    options?: ApiRequestOptions,
  ) =>
    expecting(brandFactSchema, 'projects.updateBrandFact').patch(
      `/projects/${projectId}/brand-facts/${factId}`,
      input,
      options,
    ),
  getFactCheckPrompts: async (projectId: string, options?: ApiRequestOptions) =>
    expecting(factCheckPromptListSchema, 'projects.getFactCheckPrompts').get(
      `/projects/${projectId}/fact-check/prompts`,
      options,
    ),
  setFactCheckPrompts: async (
    projectId: string,
    input: FactCheckPromptsRequest,
    options?: ApiRequestOptions,
  ) =>
    expecting(factCheckPromptListSchema, 'projects.setFactCheckPrompts').put(
      `/projects/${projectId}/fact-check/prompts`,
      input,
      options,
    ),
  importBrandFacts: async (
    projectId: string,
    input: BrandFactImportRequest,
    options?: ApiRequestOptions,
  ) =>
    expecting(brandFactImportResultSchema, 'projects.importBrandFacts').post(
      `/projects/${projectId}/brand-facts/import`,
      input,
      options,
    ),
  getBusinessMap: async (projectId: string, options?: ApiRequestOptions) =>
    expecting(businessMapSchema, 'projects.getBusinessMap').get(
      `/projects/${projectId}/business-map`,
      options,
    ),
  updateBusinessMap: async (
    projectId: string,
    input: BusinessMapUpdateRequest,
    options?: ApiRequestOptions,
  ) =>
    expecting(businessMapSchema, 'projects.updateBusinessMap').put(
      `/projects/${projectId}/business-map`,
      input,
      options,
    ),
};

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
