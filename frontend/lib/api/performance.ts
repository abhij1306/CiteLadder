/**
 * Performance domain endpoints: the GSC-aligned dashboard projection, the six
 * dimension tables, the display-only range projection task, and the sync
 * pass-through that enqueues integrations sync runs.
 *
 * Read endpoints render persisted projections only (no
 * recomputation, no provider calls). A range with no persisted snapshot comes
 * back with a null `snapshot_id` and `not_run`; the caller then queues
 * `enqueueRange` for exactly that window and polls it. Series points are
 * nullable so unavailable buckets render as chart gaps, never invented zeros.
 * Every JSON response passes through `strictValidate` (fail loud on any
 * drift). All paths are relative `/api/v1` (same-origin proxy).
 */
import { mutationOptions, queryOptions, skipToken, type QueryClient } from '@tanstack/react-query';
import type { z } from 'zod';

import { type ApiRequestOptions } from './client';
import { expecting, scoped } from './request';
import { queryKeys } from './query-keys';
import type { ProjectScope } from './query-keys/scope';
import { performanceSyncEnqueueResponseSchema } from '@citeladder/contracts/integrations';
import {
  performanceDashboardSchema,
  performanceRangeTaskSchema,
  performanceTablePageSchema,
  projectReadinessSchema,
  type performanceCompareSchema,
  type performanceDimensionSchema,
  type performanceGranularitySchema,
  type performanceRangeSchema,
  type projectReadinessStageSchema,
} from '@citeladder/contracts/performance';
import { definedQuery, withQuery } from './shared';
import { startInteractiveWork } from './interactive-work';

export type PerformanceRange = z.infer<typeof performanceRangeSchema>;
export type PerformanceCompare = z.infer<typeof performanceCompareSchema>;
export type PerformanceDimension = z.infer<typeof performanceDimensionSchema>;
export type PerformanceGranularity = z.infer<typeof performanceGranularitySchema>;
export type PerformanceDashboard = z.infer<typeof performanceDashboardSchema>;
export type PerformanceWindow = PerformanceDashboard['selected'];
export type PerformanceSeriesPoint = PerformanceWindow['series']['clicks'][number];
export type PerformanceSyncEnqueueResponse = z.infer<typeof performanceSyncEnqueueResponseSchema>;
export type ProjectReadiness = z.infer<typeof projectReadinessSchema>;
export type ProjectReadinessStage = z.infer<typeof projectReadinessStageSchema>;

export type PerformanceDashboardParams = {
  range?: PerformanceRange;
  from?: string;
  to?: string;
  compare?: PerformanceCompare;
  compare_from?: string;
  compare_to?: string;
  granularity?: PerformanceGranularity;
};

export type PerformanceTableParams = {
  snapshot_id: string;
  dimension?: PerformanceDimension;
  sort?: string;
  cursor?: string;
  page_size?: number;
  compare_snapshot_id?: string;
};

const performanceApi = {
  getDashboard: async (
    projectId: string,
    params?: PerformanceDashboardParams,
    options?: ApiRequestOptions,
  ) => {
    const path = withQuery(`/projects/${projectId}/performance`, definedQuery(params));
    return expecting(performanceDashboardSchema, 'performance.getDashboard').get(path, options);
  },
  getReadiness: async (projectId: string, options?: ApiRequestOptions) =>
    expecting(projectReadinessSchema, 'performance.getReadiness').get(
      `/projects/${projectId}/readiness`,
      options,
    ),
  getTable: async (
    projectId: string,
    params: PerformanceTableParams,
    options?: ApiRequestOptions,
  ) => {
    const path = withQuery(`/projects/${projectId}/performance/table`, definedQuery(params));
    return expecting(performanceTablePageSchema, 'performance.getTable').get(path, options);
  },
  enqueueRange: async (
    projectId: string,
    params: { from: string; to: string },
    options?: ApiRequestOptions,
  ) => {
    const path = withQuery(`/projects/${projectId}/performance/range`, definedQuery(params));
    return expecting(performanceRangeTaskSchema, 'performance.enqueueRange').post(
      path,
      undefined,
      options,
    );
  },
  getRangeTask: async (projectId: string, taskId: string, options?: ApiRequestOptions) =>
    expecting(performanceRangeTaskSchema, 'performance.getRangeTask').get(
      `/projects/${projectId}/performance/range/${taskId}`,
      options,
    ),
  syncNow: async (projectId: string, options?: ApiRequestOptions) => {
    const runs = await expecting(performanceSyncEnqueueResponseSchema, 'performance.syncNow').post(
      `/projects/${projectId}/performance/sync`,
      undefined,
      options,
    );
    for (const run of runs)
      startInteractiveWork(
        `/integrations/${run.connection_id}/run?sync_run_id=${run.sync_run_id}`,
        options,
      );
    return runs;
  },
};

export const performanceQueries = {
  dashboard: (scope: ProjectScope, params: PerformanceDashboardParams) =>
    queryOptions({
      queryKey: queryKeys.performance.dashboard(scope, params),
      queryFn: ({ signal }) =>
        performanceApi.getDashboard(scope.projectId, params, scoped(scope, signal)),
    }),
  table: (scope: ProjectScope, params: PerformanceTableParams) =>
    queryOptions({
      queryKey: queryKeys.performance.table(scope, params),
      queryFn: ({ signal }) =>
        performanceApi.getTable(scope.projectId, params, scoped(scope, signal)),
    }),
  readiness: (scope: ProjectScope) =>
    queryOptions({
      queryKey: queryKeys.performance.readiness(scope),
      queryFn: ({ signal }) => performanceApi.getReadiness(scope.projectId, scoped(scope, signal)),
    }),
  rangeTask: (scope: ProjectScope, taskId: string | null) =>
    queryOptions({
      queryKey: queryKeys.performance.rangeTask(scope, taskId ?? ''),
      queryFn: taskId
        ? ({ signal }) =>
            performanceApi.getRangeTask(scope.projectId, taskId, scoped(scope, signal))
        : skipToken,
    }),
};

export const refreshPerformance = (client: QueryClient, projectId: string) =>
  client.invalidateQueries({ queryKey: queryKeys.performance.project(projectId) });

export const performanceMutations = {
  enqueueRange: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (window: { from: string; to: string }) =>
        performanceApi.enqueueRange(scope.projectId, window, scoped(scope)),
    }),
  syncNow: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: () => {
        if (!scope.workspaceId || !scope.projectId) throw new Error('Project is not available.');
        return performanceApi.syncNow(scope.projectId, scoped(scope));
      },
    }),
};
