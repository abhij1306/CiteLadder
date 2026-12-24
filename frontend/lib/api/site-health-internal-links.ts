import { mutationOptions, queryOptions } from '@tanstack/react-query';
import {
  internalLinksReadSchema,
  type InternalLinksInput,
} from '@citeladder/contracts/site-health';

import { type ApiRequestOptions } from './client';
import { expecting, scoped } from './request';
import { queryKeys } from './query-keys';
import type { ProjectScope } from './query-keys/scope';
import { SITE_HEALTH_EXECUTION_REQUEST_TIMEOUT_MS } from '@/lib/config/operational';
import { startInteractiveWork } from './interactive-work';
import { afterMutation } from './mutation-callbacks';

const root = (projectId: string) => `/projects/${projectId}/site-health/internal-links`;

const internalLinksApi = {
  async read(projectId: string, analysisId: string | undefined, options: ApiRequestOptions) {
    const path =
      root(projectId) + (analysisId ? `?analysis_id=${encodeURIComponent(analysisId)}` : '');
    return expecting(internalLinksReadSchema, 'internalLinks.read').get(path, options);
  },
  async analyze(projectId: string, input: InternalLinksInput, options: ApiRequestOptions) {
    const result = await expecting(internalLinksReadSchema, 'internalLinks.analyze').post(
      `${root(projectId)}/analyses`,
      input,
      options,
    );
    if (result.analysis?.state === 'queued' || result.analysis?.state === 'running')
      startInteractiveWork(`${root(projectId)}/analyses/${result.analysis.id}/run`, {
        ...options,
        timeoutMs: SITE_HEALTH_EXECUTION_REQUEST_TIMEOUT_MS,
      });
    return result;
  },
  async cancel(projectId: string, analysisId: string, options: ApiRequestOptions) {
    return expecting(internalLinksReadSchema, 'internalLinks.cancel').post(
      `${root(projectId)}/analyses/${analysisId}/cancel`,
      {},
      options,
    );
  },
};

export const internalLinksQueries = {
  analysis: (scope: ProjectScope, analysisId?: string) =>
    queryOptions({
      queryKey: queryKeys.siteHealth.internalLinks(scope, analysisId),
      queryFn: ({ signal }) =>
        internalLinksApi.read(scope.projectId, analysisId, { ...scoped(scope), signal }),
    }),
};

export const internalLinksMutations = {
  analyze: (scope: ProjectScope) =>
    mutationOptions({
      mutationFn: (input: InternalLinksInput) =>
        internalLinksApi.analyze(scope.projectId, input, scoped(scope)),
      onSuccess: afterMutation(({ client, data: result }) => {
        void client.invalidateQueries({
          queryKey: queryKeys.siteHealth.internalLinks(scope),
          exact: true,
          refetchType: 'none',
        });
        if (result.analysis)
          client.setQueryData(
            queryKeys.siteHealth.internalLinks(scope, result.analysis.id),
            result,
          );
      }),
    }),
  cancel: (scope: ProjectScope, shownAnalysisId?: string) =>
    mutationOptions({
      mutationFn: (analysisId: string) =>
        internalLinksApi.cancel(scope.projectId, analysisId, scoped(scope)),
      onSuccess: afterMutation(({ client, data: result }) =>
        client.setQueryData(queryKeys.siteHealth.internalLinks(scope, shownAnalysisId), result),
      ),
    }),
};
