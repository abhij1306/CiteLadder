import { mutationOptions, queryOptions, type QueryClient } from '@tanstack/react-query';
import { z } from 'zod';

import { apiClient, type ApiRequestOptions } from './client';
import { startInteractiveWork } from './interactive-work';
import { retainPreviousDataForScope, keepScope } from './query-client';
import { integrationsApi } from './integrations';
import { queryKeys } from './query-keys';
import type { ProjectScope } from './query-keys/scope';
import {
  COMMERCE_BUYER_PROMPT_REQUEST_TIMEOUT_MS,
  COMMERCE_STORE_IMPORT_REQUEST_TIMEOUT_MS,
} from '@/lib/config/operational';
import { strictValidate } from '@citeladder/contracts/validation';
import type {
  BuyerPromptDecisionRequest,
  BuyerPromptGenerateRequest,
  BuyerPromptManualRequest,
  CatalogImportApplyRequest,
  CatalogImportRequest,
  CompetitorDecisionRequest,
  CompetitorDiscoveryRequest,
  ProductEditRequest,
  ProductLifecycleRequest,
} from '@citeladder/contracts/commerce-requests';
import {
  buyerPromptSchema,
  catalogImportSchema,
  catalogImportStageSchema,
  catalogStoreSyncSchema,
  commerceCatalogSchema,
  type CatalogStoreSync,
  commerceMarketplacesSchema,
  commerceProductDetailSchema,
  commerceProductListSchema,
  commerceProductSchema,
  commerceProjectionSchema,
  commerceShoppingOverviewSchema,
  competitorDiscoverySchema,
  competitorDiscoveryTaskSchema,
  competitorCandidateSchema,
  type CommerceTarget,
  type CompetitorDiscoveryTask,
} from '@citeladder/contracts/commerce-suite';
import { afterMutation } from './mutation-callbacks';

const path = (projectId: string, suffix: string) => `/projects/${projectId}/commerce/${suffix}`;

export const commerceApi = {
  catalog: async (projectId: string, options?: ApiRequestOptions) =>
    strictValidate(
      commerceCatalogSchema,
      await apiClient.get(path(projectId, 'catalog'), options),
      'commerce.catalog',
    ),
  catalogProjection: async (projectId: string, options?: ApiRequestOptions) =>
    strictValidate(
      commerceProjectionSchema,
      await apiClient.get(path(projectId, 'catalog/projection'), options),
      'commerce.catalogProjection',
    ),
  stageImport: async (
    projectId: string,
    input: CatalogImportRequest,
    options?: ApiRequestOptions,
  ) =>
    strictValidate(
      catalogImportStageSchema,
      await apiClient.post(
        path(projectId, 'catalog/imports'),
        input,
        input.source === 'shopify' || input.source === 'bigcommerce'
          ? { ...options, timeoutMs: COMMERCE_STORE_IMPORT_REQUEST_TIMEOUT_MS }
          : options,
      ),
      'commerce.stageImport',
    ),
  storeSync: async (projectId: string, options?: ApiRequestOptions) =>
    strictValidate(
      catalogStoreSyncSchema.nullable(),
      await apiClient.get(path(projectId, 'catalog/store-sync'), options),
      'commerce.storeSync',
    ),
  applyImport: async (
    {
      projectId,
      importId,
      input,
    }: Readonly<{ projectId: string; importId: string; input: CatalogImportApplyRequest }>,
    options?: ApiRequestOptions,
  ) =>
    strictValidate(
      catalogImportSchema,
      await apiClient.post(path(projectId, `catalog/imports/${importId}/apply`), input, options),
      'commerce.applyImport',
    ),
  competitors: async (projectId: string, options?: ApiRequestOptions) =>
    strictValidate(
      z.array(competitorCandidateSchema),
      await apiClient.get(path(projectId, 'competitors'), options),
      'commerce.competitors',
    ),
  discoverCompetitors: async (
    projectId: string,
    input: CompetitorDiscoveryRequest,
    options?: ApiRequestOptions,
  ) => {
    const discovery = strictValidate(
      competitorDiscoverySchema,
      await apiClient.post(path(projectId, 'competitors/discover'), input, options),
      'commerce.discoverCompetitors',
    );
    startInteractiveWork(path(projectId, 'competitors/discoveries/run'), options, discovery);
    return discovery;
  },
  competitorDiscoveries: async (
    projectId: string,
    taskIds?: string[],
    options?: ApiRequestOptions,
  ) => {
    const query = (taskIds ?? []).map((id) => `task_ids=${encodeURIComponent(id)}`).join('&');
    const search = query ? `?${query}` : '';
    return strictValidate(
      z.array(competitorDiscoveryTaskSchema),
      await apiClient.get(`${path(projectId, 'competitors/discoveries')}${search}`, options),
      'commerce.competitorDiscoveries',
    );
  },
  decideCompetitor: async (
    {
      projectId,
      candidateId,
      input,
    }: Readonly<{ projectId: string; candidateId: string; input: CompetitorDecisionRequest }>,
    options?: ApiRequestOptions,
  ) =>
    strictValidate(
      competitorCandidateSchema,
      await apiClient.patch(path(projectId, `competitors/${candidateId}`), input, options),
      'commerce.decideCompetitor',
    ),
  buyerPrompts: async (projectId: string, options?: ApiRequestOptions) =>
    strictValidate(
      z.array(buyerPromptSchema),
      await apiClient.get(path(projectId, 'buyer-prompts'), options),
      'commerce.buyerPrompts',
    ),
  generateBuyerPrompts: async (
    projectId: string,
    input: BuyerPromptGenerateRequest,
    options?: ApiRequestOptions,
  ) =>
    strictValidate(
      z.array(buyerPromptSchema),
      await apiClient.post(path(projectId, 'buyer-prompts/generate'), input, {
        ...options,
        timeoutMs: COMMERCE_BUYER_PROMPT_REQUEST_TIMEOUT_MS,
      }),
      'commerce.generateBuyerPrompts',
    ),
  addBuyerPrompt: async (
    projectId: string,
    input: BuyerPromptManualRequest,
    options?: ApiRequestOptions,
  ) =>
    strictValidate(
      buyerPromptSchema,
      await apiClient.post(path(projectId, 'buyer-prompts/manual'), input, options),
      'commerce.addBuyerPrompt',
    ),
  decideBuyerPrompt: async (
    {
      projectId,
      promptId,
      input,
    }: Readonly<{ projectId: string; promptId: string; input: BuyerPromptDecisionRequest }>,
    options?: ApiRequestOptions,
  ) =>
    strictValidate(
      buyerPromptSchema,
      await apiClient.patch(path(projectId, `buyer-prompts/${promptId}`), input, options),
      'commerce.decideBuyerPrompt',
    ),
  editProduct: async (
    {
      projectId,
      productId,
      input,
    }: Readonly<{ projectId: string; productId: string; input: ProductEditRequest }>,
    options?: ApiRequestOptions,
  ) =>
    strictValidate(
      commerceProductSchema,
      await apiClient.patch(
        path(projectId, 'products/' + encodeURIComponent(productId)),
        input,
        options,
      ),
      'commerce.editProduct',
    ),
  setProductLifecycle: async (
    {
      projectId,
      productId,
      input,
    }: Readonly<{ projectId: string; productId: string; input: ProductLifecycleRequest }>,
    options?: ApiRequestOptions,
  ) =>
    strictValidate(
      commerceProductSchema,
      await apiClient.put(
        path(projectId, `products/${encodeURIComponent(productId)}/lifecycle`),
        input,
        options,
      ),
      'commerce.setProductLifecycle',
    ),
  products: async (
    {
      projectId,
      search,
      cursor,
    }: Readonly<{ projectId: string; search: string; cursor: string | null }>,
    options?: ApiRequestOptions,
  ) => {
    const params = new URLSearchParams(search);
    if (cursor) params.set('cursor', cursor);
    return strictValidate(
      commerceProductListSchema,
      await apiClient.get(`${path(projectId, 'products')}?${params.toString()}`, options),
      'commerce.products',
    );
  },
  overview: async (projectId: string, search: string, options?: ApiRequestOptions) =>
    strictValidate(
      commerceShoppingOverviewSchema,
      await apiClient.get(`${path(projectId, 'overview')}?${search}`, options),
      'commerce.overview',
    ),
  marketplaces: async (projectId: string, search: string, options?: ApiRequestOptions) =>
    strictValidate(
      commerceMarketplacesSchema,
      await apiClient.get(`${path(projectId, 'marketplaces')}?${search}`, options),
      'commerce.marketplaces',
    ),
  productDetail: async (
    {
      projectId,
      holderId,
      search,
    }: Readonly<{ projectId: string; holderId: string; search: string }>,
    options?: ApiRequestOptions,
  ) => {
    const resource = path(projectId, 'products/' + encodeURIComponent(holderId));
    return strictValidate(
      commerceProductDetailSchema,
      await apiClient.get(`${resource}?${search}`, options),
      'commerce.productDetail',
    );
  },
};

const scoped = (scope: ProjectScope, signal?: AbortSignal) => ({
  signal,
  workspaceId: scope.workspaceId,
});

const STORE_SYNC_POLL_MS = 3_000;
const STORE_SYNC_ACTIVE = new Set(['queued', 'leased', 'running', 'retry_wait']);

export const commerceQueries = {
  catalog: (scope: ProjectScope) =>
    queryOptions({
      queryKey: queryKeys.commerce.catalog(scope),
      queryFn: ({ signal }) => commerceApi.catalog(scope.projectId, scoped(scope, signal)),
    }),
  storeSync: (scope: ProjectScope) =>
    queryOptions({
      queryKey: queryKeys.commerce.storeSync(scope),
      queryFn: async ({ signal, client, queryKey }) => {
        const before = client.getQueryData<CatalogStoreSync | null>(queryKey)?.last_import;
        const next = await commerceApi.storeSync(scope.projectId, scoped(scope, signal));
        if (before && next?.last_import && next.last_import.applied_at !== before.applied_at)
          await refreshCatalogProduct(client, scope.projectId);
        return next;
      },
      refetchInterval: (query) => {
        const status = query.state.data?.sync?.status;
        return status && STORE_SYNC_ACTIVE.has(status) ? STORE_SYNC_POLL_MS : false;
      },
    }),
  catalogProjection: (scope: ProjectScope) =>
    queryOptions({
      queryKey: queryKeys.commerce.catalogProjection(scope),
      queryFn: ({ signal }) =>
        commerceApi.catalogProjection(scope.projectId, scoped(scope, signal)),
    }),
  products: (scope: ProjectScope, search: string, cursor: string | null) =>
    queryOptions({
      queryKey: queryKeys.commerce.products(scope, search, cursor),
      queryFn: ({ signal }) =>
        commerceApi.products({ projectId: scope.projectId, search, cursor }, scoped(scope, signal)),
      placeholderData: keepScope(scope.projectId),
    }),
  overview: (scope: ProjectScope, search: string) =>
    queryOptions({
      queryKey: queryKeys.commerce.overview(scope, search),
      queryFn: ({ signal }) => commerceApi.overview(scope.projectId, search, scoped(scope, signal)),
      placeholderData: keepScope(scope.projectId),
    }),
  marketplaces: (scope: ProjectScope, search: string) =>
    queryOptions({
      queryKey: queryKeys.commerce.marketplaces(scope, search),
      queryFn: ({ signal }) =>
        commerceApi.marketplaces(scope.projectId, search, scoped(scope, signal)),
      placeholderData: keepScope(scope.projectId),
    }),
  competitors: (scope: ProjectScope) =>
    queryOptions({
      queryKey: queryKeys.commerce.competitors(scope),
      queryFn: ({ signal }) => commerceApi.competitors(scope.projectId, scoped(scope, signal)),
    }),
  buyerPrompts: (scope: ProjectScope) =>
    queryOptions({
      queryKey: queryKeys.commerce.buyerPrompts(scope),
      queryFn: ({ signal }) => commerceApi.buyerPrompts(scope.projectId, scoped(scope, signal)),
    }),
  productDetail: (scope: ProjectScope, holderId: string, search: string) =>
    queryOptions({
      queryKey: queryKeys.commerce.productDetail(scope, holderId, search),
      queryFn: ({ signal }) =>
        commerceApi.productDetail(
          { projectId: scope.projectId, holderId, search },
          scoped(scope, signal),
        ),
      placeholderData: (previous, previousQuery) =>
        previous?.product.holder_id === holderId
          ? retainPreviousDataForScope(scope.projectId, previous, previousQuery)
          : undefined,
    }),
  discoveries: (scope: ProjectScope, taskIds: readonly string[]) => {
    const queryKey = taskIds.length
      ? queryKeys.commerce.discoveryTasks(scope, taskIds)
      : queryKeys.commerce.activeDiscoveries(scope);
    return queryOptions({
      queryKey,
      queryFn: async ({ client, signal }) => {
        const previous = client.getQueryData<DiscoveryTasks>(queryKey);
        const next = await commerceApi.competitorDiscoveries(
          scope.projectId,
          taskIds.length ? [...taskIds] : undefined,
          scoped(scope, signal),
        );
        if (discoveryFinished(previous, next)) void refreshCompetitors(client, scope.projectId);
        return next;
      },
    });
  },
};

type DiscoveryTasks = readonly CompetitorDiscoveryTask[];

export function discoveryFinished(
  previous: DiscoveryTasks | undefined,
  next: DiscoveryTasks,
): boolean {
  const before = new Map((previous ?? []).map((task) => [task.id, task.terminal]));
  if (next.some((task) => task.terminal && before.get(task.id) !== true)) return true;
  const present = new Set(next.map((task) => task.id));
  return [...before].some(([id, terminal]) => !terminal && !present.has(id));
}

export const refreshCatalog = (
  client: QueryClient,
  projectId: string,
  { joinInFlight = false }: { joinInFlight?: boolean } = {},
) =>
  client.invalidateQueries(
    { queryKey: queryKeys.commerce.resource(projectId, 'catalog') },
    { cancelRefetch: !joinInFlight },
  );

const refreshProducts = (client: QueryClient, projectId: string) =>
  Promise.all(
    (['products', 'overview'] as const).map((resource) =>
      client.invalidateQueries({ queryKey: queryKeys.commerce.resource(projectId, resource) }),
    ),
  );

const refreshProductDetails = (client: QueryClient, projectId: string) =>
  client.invalidateQueries({ queryKey: queryKeys.commerce.resource(projectId, 'product-detail') });

const refreshCatalogProduct = (client: QueryClient, projectId: string) =>
  Promise.all([
    refreshCatalog(client, projectId),
    refreshProducts(client, projectId),
    refreshProductDetails(client, projectId),
  ]);

const refreshCompetitors = (client: QueryClient, projectId: string) =>
  client.invalidateQueries({ queryKey: queryKeys.commerce.resource(projectId, 'competitors') });

const refreshBuyerPrompts = (client: QueryClient, projectId: string) =>
  client.invalidateQueries({ queryKey: queryKeys.commerce.resource(projectId, 'buyer-prompts') });

export const commerceMutations = {
  stageImport: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (input: CatalogImportRequest) =>
        commerceApi.stageImport(scope.projectId, input, scoped(scope)),
    }),
  applyImport: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: ({ importId, ...input }: { importId: string } & CatalogImportApplyRequest) =>
        commerceApi.applyImport({ projectId: scope.projectId, importId, input }, scoped(scope)),
      onSuccess: afterMutation(({ client }) =>
        Promise.all([
          refreshCatalogProduct(client, scope.projectId),
          client.invalidateQueries({ queryKey: queryKeys.commerce.storeSync(scope) }),
        ]),
      ),
    }),
  resyncStore: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (connectionId: string) =>
        integrationsApi.sync(
          connectionId,
          { project_id: scope.projectId },
          { workspaceId: scope.workspaceId },
        ),
      onSuccess: afterMutation(({ client }) =>
        client.invalidateQueries({ queryKey: queryKeys.commerce.storeSync(scope) }),
      ),
    }),
  discoverCompetitors: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (targets: CommerceTarget[]) =>
        commerceApi.discoverCompetitors(scope.projectId, { targets }, scoped(scope)),
    }),
  decideCompetitor: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: ({ id, decision }: { id: string } & CompetitorDecisionRequest) =>
        commerceApi.decideCompetitor(
          { projectId: scope.projectId, candidateId: id, input: { decision } },
          scoped(scope),
        ),
      onSuccess: afterMutation(({ client }) =>
        Promise.all([
          refreshCompetitors(client, scope.projectId),
          refreshProducts(client, scope.projectId),
          refreshProductDetails(client, scope.projectId),
        ]),
      ),
    }),
  editProduct: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: ({ id, ...input }: { id: string } & ProductEditRequest) =>
        commerceApi.editProduct(
          { projectId: scope.projectId, productId: id, input },
          scoped(scope),
        ),
      onSuccess: afterMutation(({ client }) => refreshCatalogProduct(client, scope.projectId)),
    }),
  setProductLifecycle: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: ({ id, ...input }: { id: string } & ProductLifecycleRequest) =>
        commerceApi.setProductLifecycle(
          { projectId: scope.projectId, productId: id, input },
          scoped(scope),
        ),
      onSuccess: afterMutation(({ client }) => refreshCatalogProduct(client, scope.projectId)),
    }),
  generateBuyerPrompts: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: ({
        input,
        idempotencyKey,
      }: {
        input: BuyerPromptGenerateRequest;
        idempotencyKey: string;
      }) =>
        commerceApi.generateBuyerPrompts(scope.projectId, input, {
          ...scoped(scope),
          idempotencyKey,
        }),
      onSuccess: afterMutation(({ client }) => refreshBuyerPrompts(client, scope.projectId)),
    }),
  addBuyerPrompt: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (input: BuyerPromptManualRequest) =>
        commerceApi.addBuyerPrompt(scope.projectId, input, scoped(scope)),
      onSuccess: afterMutation(({ client }) => refreshBuyerPrompts(client, scope.projectId)),
    }),
  decideBuyerPrompt: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: ({ id, approved }: { id: string; approved: boolean }) =>
        commerceApi.decideBuyerPrompt(
          { projectId: scope.projectId, promptId: id, input: { approved } },
          scoped(scope),
        ),
      onSuccess: afterMutation(({ client }) => refreshBuyerPrompts(client, scope.projectId)),
    }),
};

type CatalogReadCount = { readAt: number; count: number };

export function followCatalogAnalysis(
  client: QueryClient,
  scope: ProjectScope,
  { readAt, analyzed }: { readAt: number; analyzed: number },
) {
  const key = queryKeys.commerce.catalogReadCount(scope);
  const recorded = client.getQueryData<CatalogReadCount>(key);
  const current = recorded?.readAt === readAt ? recorded : undefined;
  if (!current) client.setQueryData<CatalogReadCount>(key, { readAt, count: analyzed });
  else if (current.count !== analyzed) void refreshCatalog(client, scope.projectId);
}
