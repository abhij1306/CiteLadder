import { mutationOptions, queryOptions, skipToken, type QueryClient } from '@tanstack/react-query';
import type { z } from 'zod';

import { apiClient, type ApiRequestOptions } from './client';
import { retainPreviousDataForScope } from './query-client';
import { queryKeys } from './query-keys';
import type { ProjectScope } from './query-keys/scope';
import {
  aiReferralsSchema,
  aiSourceSchema,
  aiTrafficOverviewSchema,
  botCrawlersResponseSchema,
  botActivityResponseSchema,
  crawlCoverageResponseSchema,
  crawlSourceListSchema,
  crawlTokenSchema,
  crawlVerificationSchema,
  crawlSourceIdSchema,
  crawlCatalogSchema,
  crawlUploadSchema,
  crawlReceiptSchema,
  aiTrafficPagesSchema,
  aiTrafficUrlSchema,
  aiTrafficInsightsSchema,
} from '@citeladder/contracts/ai-traffic';
import { type snapshotGranularitySchema } from '@citeladder/contracts/analytics';
import type {
  CrawlSourceCreateRequest,
  CrawlUploadBatchRequest,
  CrawlUploadCompleteRequest,
  CrawlUploadCreateRequest,
} from '@citeladder/contracts/crawl-log-requests';
import { strictValidate } from '@citeladder/contracts/validation';
import { definedQuery, withQuery } from './shared';
import { afterMutation } from './mutation-callbacks';

type SnapshotGranularity = z.infer<typeof snapshotGranularitySchema>;
export type AiReferrals = z.infer<typeof aiReferralsSchema>;
export type AiSource = z.infer<typeof aiSourceSchema>;

type AiReferralsWindow = { from: string; to: string } | { from?: never; to?: never };

export type AiReferralsRangeParams =
  | { range: string; from?: never; to?: never }
  | { range?: never };

export type AiReferralsWindowParams = (AiReferralsWindow | AiReferralsRangeParams) & {
  granularity?: SnapshotGranularity;
};

export const aiTrafficApi = {
  pages: (projectId: string, filters: TrafficFilters = {}, options?: ApiRequestOptions) =>
    read({ projectId, path: 'ai-traffic/pages', schema: aiTrafficPagesSchema, filters }, options),
  url: (
    {
      projectId,
      urlHash,
      filters = {},
    }: Readonly<{ projectId: string; urlHash: string; filters?: TrafficFilters }>,
    options?: ApiRequestOptions,
  ) =>
    read(
      { projectId, path: 'ai-traffic/pages/' + urlHash, schema: aiTrafficUrlSchema, filters },
      options,
    ),
  insights: (projectId: string, filters: TrafficFilters = {}, options?: ApiRequestOptions) =>
    read(
      { projectId, path: 'ai-traffic/insights', schema: aiTrafficInsightsSchema, filters },
      options,
    ),
  overview: (projectId: string, filters: TrafficFilters = {}, options?: ApiRequestOptions) =>
    read(
      { projectId, path: 'ai-traffic/overview', schema: aiTrafficOverviewSchema, filters },
      options,
    ),
  crawlers: (projectId: string, filters: TrafficFilters = {}, options?: ApiRequestOptions) =>
    read(
      { projectId, path: 'ai-traffic/crawlers', schema: botCrawlersResponseSchema, filters },
      options,
    ),
  activity: (projectId: string, filters: TrafficFilters = {}, options?: ApiRequestOptions) =>
    read(
      { projectId, path: 'ai-traffic/activity', schema: botActivityResponseSchema, filters },
      options,
    ),
  coverage: (projectId: string, filters: TrafficFilters = {}, options?: ApiRequestOptions) =>
    read(
      { projectId, path: 'ai-traffic/coverage', schema: crawlCoverageResponseSchema, filters },
      options,
    ),
  sources: (projectId: string, options?: ApiRequestOptions) =>
    read(
      { projectId, path: 'crawl-logs/sources', schema: crawlSourceListSchema, filters: {} },
      options,
    ),
  catalog: (projectId: string, options?: ApiRequestOptions) =>
    read(
      { projectId, path: 'crawl-logs/catalog', schema: crawlCatalogSchema, filters: {} },
      options,
    ),
  createSource: (projectId: string, input: CrawlSourceCreateRequest, options?: ApiRequestOptions) =>
    write({ projectId, path: 'crawl-logs/sources', input, schema: crawlTokenSchema }, options),
  mutateSource: (
    {
      projectId,
      sourceId,
      action,
    }: Readonly<{ projectId: string; sourceId: string; action: 'rotate' | 'revoke' }>,
    options?: ApiRequestOptions,
  ) =>
    write(
      {
        projectId,
        path: 'crawl-logs/sources/' + sourceId + '/' + action,
        input: {},
        schema: crawlTokenSchema,
      },
      options,
    ),
  verifySource: (projectId: string, sourceId: string, options?: ApiRequestOptions) =>
    write(
      {
        projectId,
        path: 'crawl-logs/sources/' + sourceId + '/verify',
        input: {},
        schema: crawlVerificationSchema,
      },
      options,
    ),
  confirmSinkFilter: (projectId: string, sourceId: string, options?: ApiRequestOptions) =>
    write(
      {
        projectId,
        path: 'crawl-logs/sources/' + sourceId + '/filter-confirmation',
        input: {},
        schema: crawlSourceIdSchema,
      },
      options,
    ),
  createUpload: (
    {
      projectId,
      sourceId,
      filename,
      size,
    }: Readonly<{ projectId: string; sourceId: string; filename: string; size: number }>,
    options?: ApiRequestOptions,
  ) =>
    write(
      {
        projectId,
        path: 'crawl-logs/sources/' + sourceId + '/uploads',
        input: { filename, size_bytes: size } satisfies CrawlUploadCreateRequest,
        schema: crawlUploadSchema,
      },
      options,
    ),
  uploadStatus: (
    {
      projectId,
      sourceId,
      uploadId,
    }: Readonly<{ projectId: string; sourceId: string; uploadId: string }>,
    options?: ApiRequestOptions,
  ) =>
    read(
      {
        projectId,
        path: 'crawl-logs/sources/' + sourceId + '/uploads/' + uploadId,
        schema: crawlUploadSchema,
        filters: {},
      },
      options,
    ),
  uploadBatch: (
    {
      projectId,
      sourceId,
      uploadId,
      seq,
      lines,
    }: Readonly<{
      projectId: string;
      sourceId: string;
      uploadId: string;
      seq: number;
      lines: string[];
    }>,
    options?: ApiRequestOptions,
  ) =>
    write(
      {
        projectId,
        path: 'crawl-logs/sources/' + sourceId + '/uploads/' + uploadId + '/batches',
        input: { seq, lines } satisfies CrawlUploadBatchRequest,
        schema: crawlReceiptSchema,
      },
      options,
    ),
  completeUpload: (
    {
      projectId,
      sourceId,
      uploadId,
      input,
    }: Readonly<{
      projectId: string;
      sourceId: string;
      uploadId: string;
      input: CrawlUploadCompleteRequest;
    }>,
    options?: ApiRequestOptions,
  ) =>
    write(
      {
        projectId,
        path: 'crawl-logs/sources/' + sourceId + '/uploads/' + uploadId + '/complete',
        input,
        schema: crawlUploadSchema,
      },
      options,
    ),
  export: (
    {
      projectId,
      view,
      filters = {},
    }: Readonly<{
      projectId: string;
      view: 'crawlers' | 'activity' | 'pages';
      filters?: TrafficFilters;
    }>,
    options?: ApiRequestOptions,
  ) =>
    apiClient.getBlob(
      withQuery(
        '/projects/' + projectId + '/ai-traffic/' + view + '/export',
        definedQuery(filters),
      ),
      options,
    ),
  getDashboard: async (
    projectId: string,
    params?: AiReferralsWindowParams,
    options?: ApiRequestOptions,
  ) => {
    const path = withQuery(`/projects/${projectId}/ai-traffic/referrals`, definedQuery(params));
    const response = await apiClient.get<AiReferrals>(path, options);
    return strictValidate(aiReferralsSchema, response, 'aiReferrals.getDashboard');
  },
};
export type TrafficFilters = Record<string, string | number | undefined | null>;
export type TrafficTableScope = Readonly<{
  workspaceId: string;
  projectId: string;
  filters: TrafficFilters;
}>;

const scoped = (scope: ProjectScope, signal?: AbortSignal) => ({
  signal,
  workspaceId: scope.workspaceId,
});

export const aiTrafficQueries = {
  sources: (scope: ProjectScope) =>
    queryOptions({
      queryKey: queryKeys.aiTraffic.view(scope, 'sources'),
      queryFn: ({ signal }) => aiTrafficApi.sources(scope.projectId, scoped(scope, signal)),
    }),
  overview: (scope: ProjectScope, filters: TrafficFilters) =>
    queryOptions({
      queryKey: queryKeys.aiTraffic.view(scope, 'overview', filters),
      queryFn: ({ signal }) =>
        aiTrafficApi.overview(scope.projectId, filters, scoped(scope, signal)),
    }),
  insights: (scope: ProjectScope, range: string) =>
    queryOptions({
      queryKey: queryKeys.aiTraffic.view(scope, 'insights', { range }),
      queryFn: ({ signal }) =>
        aiTrafficApi.insights(scope.projectId, { range }, scoped(scope, signal)),
    }),
  catalog: (scope: ProjectScope) =>
    queryOptions({
      queryKey: queryKeys.aiTraffic.view(scope, 'catalog'),
      queryFn: ({ signal }) => aiTrafficApi.catalog(scope.projectId, scoped(scope, signal)),
    }),
  crawlers: (scope: ProjectScope, filters: TrafficFilters) =>
    queryOptions({
      queryKey: queryKeys.aiTraffic.view(scope, 'crawlers', filters),
      queryFn: ({ signal }) =>
        aiTrafficApi.crawlers(scope.projectId, filters, scoped(scope, signal)),
    }),
  activity: (scope: ProjectScope, filters: TrafficFilters) =>
    queryOptions({
      queryKey: queryKeys.aiTraffic.view(scope, 'activity', filters),
      queryFn: ({ signal }) =>
        aiTrafficApi.activity(scope.projectId, filters, scoped(scope, signal)),
    }),
  pages: (scope: ProjectScope, filters: TrafficFilters) =>
    queryOptions({
      queryKey: queryKeys.aiTraffic.view(scope, 'pages', filters),
      queryFn: ({ signal }) => aiTrafficApi.pages(scope.projectId, filters, scoped(scope, signal)),
    }),
  coverage: (scope: ProjectScope, filters: TrafficFilters) =>
    queryOptions({
      queryKey: queryKeys.aiTraffic.view(scope, 'coverage', filters),
      queryFn: ({ signal }) =>
        aiTrafficApi.coverage(scope.projectId, filters, scoped(scope, signal)),
    }),
  url: (scope: ProjectScope, urlHash: string | null, filters: TrafficFilters) =>
    queryOptions({
      queryKey: queryKeys.aiTraffic.view(scope, 'url', { urlHash, ...filters }),
      queryFn: urlHash
        ? ({ signal }) =>
            aiTrafficApi.url(
              { projectId: scope.projectId, urlHash, filters },
              scoped(scope, signal),
            )
        : skipToken,
    }),
  dashboard: (scope: ProjectScope, params: AiReferralsWindowParams) =>
    queryOptions({
      queryKey: queryKeys.aiTraffic.dashboard(scope, params),
      queryFn: ({ signal }) =>
        aiTrafficApi.getDashboard(scope.projectId, params, scoped(scope, signal)),
      placeholderData: (previousData, previousQuery) =>
        previousQuery?.queryKey.includes(scope.workspaceId)
          ? retainPreviousDataForScope(scope.projectId, previousData, previousQuery)
          : undefined,
    }),
};

export const refreshAiTraffic = (client: QueryClient, projectId: string) =>
  client.invalidateQueries({ queryKey: queryKeys.aiTraffic.project(projectId) });

export const refreshCrawlSources = (client: QueryClient, projectId: string) =>
  client.invalidateQueries({ queryKey: queryKeys.aiTraffic.resource(projectId, 'sources') });

export type CrawlSourceAction =
  | Readonly<{ kind: 'create'; input: CrawlSourceCreateRequest }>
  | Readonly<{ kind: 'rotate' | 'revoke'; id: string }>;

export const aiTrafficMutations = {
  source: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (action: CrawlSourceAction) =>
        action.kind === 'create'
          ? aiTrafficApi.createSource(scope.projectId, action.input, scoped(scope))
          : aiTrafficApi.mutateSource(
              { projectId: scope.projectId, sourceId: action.id, action: action.kind },
              scoped(scope),
            ),
      onSuccess: afterMutation(({ client }) => refreshAiTraffic(client, scope.projectId)),
    }),
  verifySource: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (sourceId: string) =>
        aiTrafficApi.verifySource(scope.projectId, sourceId, scoped(scope)),
      onSuccess: afterMutation(({ client }) => refreshAiTraffic(client, scope.projectId)),
    }),
  confirmSinkFilter: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (sourceId: string) =>
        aiTrafficApi.confirmSinkFilter(scope.projectId, sourceId, scoped(scope)),
      onSuccess: afterMutation(({ client }) => refreshAiTraffic(client, scope.projectId)),
    }),
};

async function read<T>(
  {
    projectId,
    path,
    schema,
    filters,
  }: Readonly<{ projectId: string; path: string; schema: z.ZodType<T>; filters: TrafficFilters }>,
  options?: ApiRequestOptions,
): Promise<T> {
  return strictValidate(
    schema,
    await apiClient.get(
      withQuery('/projects/' + projectId + '/' + path, definedQuery(filters)),
      options,
    ),
    path,
  );
}
async function write<T>(
  {
    projectId,
    path,
    input,
    schema,
  }: Readonly<{
    projectId: string;
    path: string;
    input: Record<string, unknown>;
    schema: z.ZodType<T>;
  }>,
  options?: ApiRequestOptions,
): Promise<T> {
  return strictValidate(
    schema,
    await apiClient.post('/projects/' + projectId + '/' + path, input, options),
    path,
  );
}
