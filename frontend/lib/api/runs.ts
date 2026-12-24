/**
 * Runs (audits) + executions domain endpoints: launch, list, poll detail,
 * cancel, executions list + single-execution evidence, and export URLs. Run
 * progress is polling-first (`getAudit`). Every JSON response passes through
 * `strictValidate`.
 */
import { z } from 'zod';
import { mutationOptions, queryOptions, skipToken, type QueryClient } from '@tanstack/react-query';

import { API_BASE_URL } from '@/lib/config/operational';
import { TABLE_DEFAULT_PAGE_SIZE } from '@/lib/config/tables';
import { apiClient, type ApiRequestOptions } from './client';
import { expecting, scoped } from './request';
import { noteNewestStart } from './start-request';
import { queryKeys } from './query-keys';
import type { ProjectScope } from './query-keys/scope';
import {
  auditEstimateSchema,
  auditPageSchema,
  auditScheduleSchema,
  auditSchema,
  type AuditListSort,
  type AuditScope,
  executionEvidenceSchema,
  executionSchema,
} from '@citeladder/contracts/audits';
import type {
  AuditEstimateRequest,
  AuditLaunchRequest,
  AuditRepairRequest,
  AuditScheduleCreateRequest,
  AuditScheduleUpdateRequest,
} from '@citeladder/contracts/audit-requests';
import { definedQuery, withQuery } from './shared';
import { startInteractiveWork } from './interactive-work';
import type { AuditStatus, PromptAnswerSearch } from '@citeladder/contracts';
import { promptAnswerPageSchema } from '@citeladder/contracts/visibility-prompt-answers';
import { afterMutation, afterMutationError } from './mutation-callbacks';

export type RunsPageParams = Readonly<{
  audit_scope?: AuditScope;
  market?: string;
  status?: readonly AuditStatus[];
  completed_from?: string;
  completed_to?: string;
  sort?: AuditListSort;
  descending?: boolean;
  page?: number;
  page_size?: number;
}>;

export const RUNS_SCREEN_PARAMS: RunsPageParams = {
  status: [],
  sort: 'created',
  descending: true,
  page: 1,
  page_size: TABLE_DEFAULT_PAGE_SIZE,
};

export type PromptAnswerParams = Readonly<{
  market?: string;
  engine?: string;
  from?: string;
  brand?: string;
  cited?: boolean;
  search?: PromptAnswerSearch;
  cursor?: string;
  limit?: number;
}>;

const auditListSchema = z.array(auditSchema);
const executionListSchema = z.array(executionSchema);
const auditScheduleListSchema = z.array(auditScheduleSchema);

const startsWithNewestRun = ({ page_size: _size, ...params }: RunsPageParams) =>
  params.sort === 'created' &&
  params.descending === true &&
  params.page === 1 &&
  !params.status?.length &&
  Object.keys(params).every((name) => ['sort', 'descending', 'page', 'status'].includes(name));

export const runsApi = {
  estimateAudit: async (input: AuditEstimateRequest, options?: ApiRequestOptions) =>
    expecting(auditEstimateSchema, 'runs.estimateAudit').post('/audits/estimate', input, options),
  launchAudit: async (input: AuditLaunchRequest, options?: ApiRequestOptions) => {
    const audits = await expecting(auditListSchema, 'runs.launchAudit').start(
      '/audits',
      input,
      options,
    );
    for (const audit of audits) startInteractiveWork(`/audits/${audit.id}/run`, options);
    return audits;
  },
  listAudits: async (scope: ProjectScope, params: RunsPageParams, options?: ApiRequestOptions) => {
    const path = withQuery('/audits', definedQuery({ project_id: scope.projectId, ...params }));
    const list = await expecting(auditPageSchema, 'runs.listAudits').get(path, options);
    if (startsWithNewestRun(params))
      noteNewestStart(
        { path: '/audits', projectId: scope.projectId, workspaceId: scope.workspaceId },
        list.items[0]?.id ?? 'none',
      );
    return list;
  },
  getAudit: async (auditId: string, options?: ApiRequestOptions) =>
    expecting(auditSchema, 'runs.getAudit').get(`/audits/${auditId}`, options),
  cancelAudit: async (auditId: string, options?: ApiRequestOptions) =>
    expecting(auditSchema, 'runs.cancelAudit').post(
      `/audits/${auditId}/cancel`,
      undefined,
      options,
    ),
  rerunFailures: async (
    auditId: string,
    input: AuditRepairRequest = {},
    options?: ApiRequestOptions,
  ) => {
    const audit = await expecting(auditSchema, 'runs.rerunFailures').post(
      `/audits/${auditId}/rerun-failures`,
      input,
      options,
    );
    startInteractiveWork(`/audits/${audit.id}/run`, options);
    return audit;
  },
  listSchedules: async (projectId: string, options?: ApiRequestOptions) =>
    expecting(auditScheduleListSchema, 'runs.listSchedules').get(
      `/projects/${projectId}/audit-schedules`,
      options,
    ),
  createSchedule: async (
    projectId: string,
    input: AuditScheduleCreateRequest,
    options?: ApiRequestOptions,
  ) =>
    expecting(auditScheduleSchema, 'runs.createSchedule').post(
      `/projects/${projectId}/audit-schedules`,
      input,
      options,
    ),
  updateSchedule: async (
    {
      projectId,
      scheduleId,
      input,
    }: { projectId: string; scheduleId: string; input: AuditScheduleUpdateRequest },
    options?: ApiRequestOptions,
  ) =>
    expecting(auditScheduleSchema, 'runs.updateSchedule').patch(
      `/projects/${projectId}/audit-schedules/${scheduleId}`,
      input,
      options,
    ),
  deleteSchedule: (projectId: string, scheduleId: string, options?: ApiRequestOptions) =>
    apiClient.delete<void>(`/projects/${projectId}/audit-schedules/${scheduleId}`, options),
  listExecutions: async (auditId: string, options?: ApiRequestOptions) =>
    expecting(executionListSchema, 'runs.listExecutions').get(
      `/audits/${auditId}/executions`,
      options,
    ),
  getExecution: async (executionId: string, options?: ApiRequestOptions) =>
    expecting(executionEvidenceSchema, 'runs.getExecution').get(
      `/executions/${executionId}`,
      options,
    ),
  listPromptExecutions: async (
    {
      scope,
      promptId,
      params,
    }: { scope: ProjectScope; promptId: string; params: PromptAnswerParams },
    options?: ApiRequestOptions,
  ) => {
    const path = withQuery(
      `/projects/${scope.projectId}/prompts/${promptId}/executions`,
      definedQuery(params),
    );
    return expecting(promptAnswerPageSchema, 'runs.listPromptExecutions').get(path, options);
  },
  downloadExport: (auditId: string, format: 'csv' | 'md', options: ApiRequestOptions) =>
    apiClient.getBlob(`/audits/${auditId}/export.${format}`, options),
  eventsUrl: (auditId: string) => `${API_BASE_URL}/audits/${auditId}/events?stream=true`,
};

export const runsQueries = {
  /**
   * The estimate for a launch the dialog would send. Keyed by the
   * workspace and the exact payload; with either missing there is
   * nothing to estimate yet, so the query skips.
   */
  estimate: (workspaceId: string | null, input: AuditEstimateRequest | null) =>
    queryOptions({
      queryKey: queryKeys.runs.estimate(workspaceId, input),
      queryFn:
        workspaceId && input
          ? ({ signal }) => runsApi.estimateAudit(input, { signal, workspaceId })
          : skipToken,
    }),
  list: (scope: ProjectScope, params: RunsPageParams) =>
    queryOptions({
      queryKey: queryKeys.runs.list(scope, params),
      queryFn: ({ signal }) => runsApi.listAudits(scope, params, { signal, ...scoped(scope) }),
    }),
  schedules: (scope: ProjectScope) =>
    queryOptions({
      queryKey: queryKeys.runs.schedules(scope),
      queryFn: ({ signal }) => runsApi.listSchedules(scope.projectId, { signal, ...scoped(scope) }),
    }),
  detail: (workspaceId: string | null, auditId: string) =>
    queryOptions({
      queryKey: queryKeys.runs.detail(workspaceId, auditId),
      queryFn: ({ signal }) => runsApi.getAudit(auditId, { signal, workspaceId }),
    }),
  executions: (workspaceId: string | null, auditId: string) =>
    queryOptions({
      queryKey: queryKeys.runs.executions(workspaceId, auditId),
      queryFn: ({ signal }) => runsApi.listExecutions(auditId, { signal, workspaceId }),
    }),
  execution: (workspaceId: string | null, executionId: string | null) =>
    queryOptions({
      queryKey: queryKeys.runs.execution(workspaceId, executionId ?? ''),
      queryFn: executionId
        ? ({ signal }) => runsApi.getExecution(executionId, { signal, workspaceId })
        : skipToken,
    }),
  promptExecutions: (scope: ProjectScope, promptId: string, params: PromptAnswerParams) =>
    queryOptions({
      queryKey: queryKeys.visibility.promptAnswers(scope, promptId, params),
      queryFn: ({ signal }) =>
        runsApi.listPromptExecutions({ scope, promptId, params }, { signal, ...scoped(scope) }),
    }),
};

export function refreshAuditResults(client: QueryClient) {
  return Promise.all([
    client.invalidateQueries({ queryKey: queryKeys.visibility.all }),
    client.invalidateQueries({ queryKey: queryKeys.commerce.all }),
  ]);
}

export const refreshAuditDetail = (client: QueryClient, auditId: string) =>
  client.invalidateQueries({ queryKey: queryKeys.runs.auditDetail(auditId) });
export const refreshAuditExecutions = (client: QueryClient, auditId: string) =>
  client.invalidateQueries({ queryKey: queryKeys.runs.auditExecutions(auditId) });

const refreshRunsAfterFailure = afterMutationError(
  ({ client }) => void client.invalidateQueries({ queryKey: queryKeys.runs.all }),
);

export const runsMutations = {
  launch: (workspaceId: string | null) =>
    mutationOptions({
      mutationFn: (input: AuditLaunchRequest) => {
        if (!workspaceId) throw new Error('Workspace is not available.');
        return runsApi.launchAudit(input, { workspaceId });
      },
      onSuccess: afterMutation(async ({ client, data: audits }) => {
        for (const audit of audits)
          client.setQueryData(queryKeys.runs.detail(workspaceId, audit.id), audit);
        await client.invalidateQueries({ queryKey: queryKeys.runs.all });
      }),
      onError: refreshRunsAfterFailure,
    }),
  cancel: (workspaceId: string | null, auditId: string) =>
    mutationOptions({
      mutationFn: () => runsApi.cancelAudit(auditId, { workspaceId }),
      onSuccess: afterMutation(({ client, data: audit }) => {
        client.setQueryData(queryKeys.runs.detail(workspaceId, auditId), audit);
        return Promise.all([
          client.invalidateQueries({ queryKey: queryKeys.runs.all }),
          refreshAuditResults(client),
        ]);
      }),
    }),
  rerunFailures: (workspaceId: string | null, auditId: string) =>
    mutationOptions({
      mutationFn: () => runsApi.rerunFailures(auditId, {}, { workspaceId }),
      onSuccess: afterMutation(({ client }) =>
        client.invalidateQueries({ queryKey: queryKeys.runs.all }),
      ),
      onError: refreshRunsAfterFailure,
    }),
  createSchedule: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (input: AuditScheduleCreateRequest) =>
        runsApi.createSchedule(scope.projectId, input, scoped(scope)),
      onSuccess: afterMutation(({ client }) =>
        client.invalidateQueries({ queryKey: queryKeys.runs.schedules(scope) }),
      ),
      onError: refreshRunsAfterFailure,
    }),
  updateSchedule: (scope: ProjectScope, scheduleId: string) =>
    mutationOptions({
      mutationFn: (input: AuditScheduleUpdateRequest) =>
        runsApi.updateSchedule({ projectId: scope.projectId, scheduleId, input }, scoped(scope)),
      onSuccess: afterMutation(({ client }) =>
        client.invalidateQueries({ queryKey: queryKeys.runs.schedules(scope) }),
      ),
    }),
  deleteSchedule: (scope: ProjectScope, scheduleId: string) =>
    mutationOptions({
      mutationFn: () => runsApi.deleteSchedule(scope.projectId, scheduleId, scoped(scope)),
      onSuccess: afterMutation(({ client }) =>
        client.invalidateQueries({ queryKey: queryKeys.runs.schedules(scope) }),
      ),
    }),
};
