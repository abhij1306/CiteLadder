import { mutationOptions, queryOptions, type QueryClient } from '@tanstack/react-query';
import type { z } from 'zod';

import {
  webAnalyticsReportSchema,
  webAnalyticsViewListSchema,
  webAnalyticsViewSchema,
  type webAnalyticsBreakdownKindSchema,
  type webAnalyticsPathSchema,
  type webAnalyticsRangeSchema,
  type webAnalyticsViewInputSchema,
} from '@citeladder/contracts/web-analytics';
import { strictValidate } from '@citeladder/contracts/validation';

import { apiClient } from './client';
import { queryKeys } from './query-keys';
import type { ProjectScope } from './query-keys/scope';
import { withQuery } from './shared';

export type WebAnalyticsReport = z.infer<typeof webAnalyticsReportSchema>;
export type ReadyWebAnalyticsReport = Extract<WebAnalyticsReport, { kind: 'ready' }>;
export type WebAnalyticsRange = z.infer<typeof webAnalyticsRangeSchema>;
export type WebAnalyticsBreakdownKind = z.infer<typeof webAnalyticsBreakdownKindSchema>;
export type WebAnalyticsBreakdown =
  ReadyWebAnalyticsReport['breakdowns'][WebAnalyticsBreakdownKind];
export type WebAnalyticsRow = Extract<WebAnalyticsBreakdown, { kind: 'ready' }>['rows'][number];
export type WebAnalyticsSeries = ReadyWebAnalyticsReport['source_trend'][number];
export type WebAnalyticsView = z.infer<typeof webAnalyticsViewSchema>;
export type WebAnalyticsViewInput = z.input<typeof webAnalyticsViewInputSchema>;
export type WebAnalyticsPath = z.infer<typeof webAnalyticsPathSchema>;

const viewsPath = (scope: ProjectScope) => `/projects/${scope.projectId}/web-analytics/views`;

export const webAnalyticsQueries = {
  report: (scope: ProjectScope, range: WebAnalyticsRange, channel: string | null = null) =>
    queryOptions({
      queryKey: queryKeys.webAnalytics.report(scope, range, channel ?? ''),
      queryFn: async ({ signal }) =>
        strictValidate(
          webAnalyticsReportSchema,
          await apiClient.get(
            withQuery(
              '/projects/' + scope.projectId + '/web-analytics',
              new URLSearchParams(channel ? { range, channel } : { range }),
            ),
            { signal, workspaceId: scope.workspaceId },
          ),
          'web-analytics',
        ),
    }),
  views: (scope: ProjectScope) =>
    queryOptions({
      queryKey: queryKeys.webAnalytics.views(scope),
      queryFn: async ({ signal }) =>
        strictValidate(
          webAnalyticsViewListSchema,
          await apiClient.get(viewsPath(scope), { signal, workspaceId: scope.workspaceId }),
          'web-analytics.views',
        ),
    }),
};

const refreshViews = (client: QueryClient) =>
  client.invalidateQueries({ queryKey: queryKeys.webAnalytics.all });

export const webAnalyticsMutations = {
  saveView: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: async (input: WebAnalyticsViewInput) =>
        strictValidate(
          webAnalyticsViewSchema,
          await apiClient.post<unknown>(viewsPath(scope), input, {
            workspaceId: scope.workspaceId,
          }),
          'web-analytics.views.create',
        ),
      // oxlint-disable-next-line max-params
      onSuccess: (_view, _input, _result, { client }) => refreshViews(client),
    }),
  deleteView: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (viewId: string) =>
        apiClient.delete<void>(`${viewsPath(scope)}/${viewId}`, {
          workspaceId: scope.workspaceId,
        }),
      // oxlint-disable-next-line max-params
      onSuccess: (_data, _viewId, _result, { client }) => refreshViews(client),
    }),
};
