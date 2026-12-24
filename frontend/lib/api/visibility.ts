/**
 * Visibility domain endpoint: the selected-run dashboard projection —
 * Visibility Score, per-engine comparison, and the brand-vs-competitor rankings
 * table. `avg_position` is present but nullable. Defaults
 * to the project's latest completed audit when `audit_id` is omitted. Response
 * passes through `strictValidate`.
 *
 * `getVisibilityTrends` is the additive cross-run trend projection
 * (`/projects/{id}/visibility/trends`): an ordered series of
 * `VisibilityTrendPoint`s over persisted `MetricSnapshot` rows, filtered by
 * engine/date and bucketed by run/week/month. Same-origin `/api/v1` only.
 */
import { z } from 'zod';
import {
  visibilityEvidenceResponseSchema,
  visibilityFanoutSummarySchema,
  visibilitySourceMoversSchema,
  visibilitySourceNearMissesSchema,
  visibilitySourceSeriesSchema,
  visibilitySourceUrlSchema,
  visibilitySourcesSchema,
} from '@citeladder/contracts/visibility-evidence';

import { apiClient, type ApiRequestOptions } from './client';
import { expecting } from './request';
import { competitorSchema } from '@citeladder/contracts/project';
import {
  observedCompetitorSchema,
  promptHistorySchema,
  promptMetricItemSchema,
  visibilityMarketsSchema,
  visibilitySchema,
} from '@citeladder/contracts/visibility';
import { surfaceRatesSchema } from '@citeladder/contracts/audits';
import { perceptionResponseSchema } from '@citeladder/contracts/visibility-perception';
import { competitorFocusSchema } from '@citeladder/contracts/visibility-competitor';
import {
  accuracyClaimPageSchema,
  accuracyFactListSchema,
  accuracyResponseSchema,
  verdictOverrideSchema,
  type ClaimStateFilter,
} from '@citeladder/contracts/fact-checking';
import type { VerdictOverrideRequest } from '@citeladder/contracts/project-requests';
import { visibilityAdsResponseSchema } from '@citeladder/contracts/visibility-ads';
import { visibilityTrendListSchema } from '@citeladder/contracts/visibility-trends';
import { visibilityMatrixSchema } from '@citeladder/contracts/visibility-matrix';
import {
  visibilityPersonasSchema,
  visibilityTopicsSchema,
} from '@citeladder/contracts/visibility-topics';
import { definedQuery, withQuery } from './shared';
import type {
  ObservedCompetitor,
  Competitor,
  PromptHistory,
  PromptMetricItem,
  VisibilityEvidenceResponse,
  VisibilityTrendPoint,
} from '@citeladder/contracts';

const promptMetricListSchema = z.array(promptMetricItemSchema);
const observedCompetitorListSchema = z.array(observedCompetitorSchema);

export type VisibilityCohortParam = 'core' | 'comparison' | 'all';

type VisibilityTrendParams = {
  market?: string;
  cohort?: VisibilityCohortParam;
  engine?: string;
  topic?: string;
  persona?: string;
  from?: string;
  to?: string;
  granularity?: string;
};

type VisibilityEvidenceParams = {
  audit_ids?: string[];
  cursor?: string;
  as_of?: string;
  outcome?: string;
  competitor?: string;
  domain?: string;
  url?: string;
  cohort?: VisibilityCohortParam;
  audit_id?: string;
  prompt_id?: string;
  engine?: string;
  topic?: string;
  from?: string;
  to?: string;
  limit?: number;
};

export type ProjectVisibilityParams = {
  audit_id?: string;
  market?: string;
  cohort?: VisibilityCohortParam;
  engine?: string;
  topic?: string;
  persona?: string;
  baseline_id?: string;
  selection_mode?: string;
  from?: string;
  to?: string;
  configuration_key?: string;
};

export type SourceSelectionParams = Omit<ProjectVisibilityParams, 'persona' | 'cohort'> & {
  audit_ids?: string[];
  cohort?: string;
};

export const INITIAL_VISIBILITY_PARAMS: ProjectVisibilityParams = {
  cohort: 'core',
  selection_mode: 'latest',
};

export const visibilityApi = {
  getPerception: async (
    projectId: string,
    params: {
      audit_id?: string;
      market?: string;
      engine?: string;
      cohort?: string;
      from?: string;
      to?: string;
    },
    options?: ApiRequestOptions,
  ) =>
    expecting(perceptionResponseSchema, 'visibility.getPerception').get(
      withQuery(`/projects/${projectId}/visibility/perception`, definedQuery(params)),
      options,
    ),
  getCompetitorFocus: async (
    projectId: string,
    params: {
      name: string;
      audit_id?: string;
      audit_ids?: string[];
      engine?: string;
      topic?: string;
      cohort?: string;
    },
    options?: ApiRequestOptions,
  ) => {
    const { name, ...selection } = params;
    return expecting(competitorFocusSchema, 'visibility.getCompetitorFocus').get(
      withQuery(
        `/projects/${projectId}/visibility/competitors/${encodeURIComponent(name)}`,
        definedQuery(selection),
      ),
      options,
    );
  },
  getAccuracy: async (
    projectId: string,
    params: { audit_id?: string; audit_ids?: string[]; engine?: string; cohort?: string },
    options?: ApiRequestOptions,
  ) =>
    expecting(accuracyResponseSchema, 'visibility.getAccuracy').get(
      withQuery(`/projects/${projectId}/visibility/accuracy`, definedQuery(params)),
      options,
    ),
  getAccuracyFacts: async (
    projectId: string,
    params: { audit_id?: string; audit_ids?: string[]; engine?: string; cohort?: string },
    options?: ApiRequestOptions,
  ) =>
    expecting(accuracyFactListSchema, 'visibility.getAccuracyFacts').get(
      withQuery(`/projects/${projectId}/visibility/accuracy/facts`, definedQuery(params)),
      options,
    ),
  getAccuracyClaims: async (
    projectId: string,
    params: {
      audit_id?: string;
      audit_ids?: string[];
      engine?: string;
      cohort?: string;
      state?: ClaimStateFilter;
      cursor?: string;
    },
    options?: ApiRequestOptions,
  ) =>
    expecting(accuracyClaimPageSchema, 'visibility.getAccuracyClaims').get(
      withQuery(`/projects/${projectId}/visibility/accuracy/claims`, definedQuery(params)),
      options,
    ),
  overrideVerdict: async (
    {
      projectId,
      verdictId,
      input,
    }: Readonly<{ projectId: string; verdictId: string; input: VerdictOverrideRequest }>,
    options?: ApiRequestOptions,
  ) =>
    expecting(verdictOverrideSchema, 'visibility.overrideVerdict').post(
      `/projects/${projectId}/claim-verdicts/${verdictId}/overrides`,
      input,
      options,
    ),
  exportAccuracyClaims: (
    projectId: string,
    params: {
      audit_id?: string;
      market?: string;
      engine?: string;
      cohort?: string;
      from?: string;
      to?: string;
      state?: ClaimStateFilter;
    },
    options?: ApiRequestOptions,
  ) =>
    apiClient.getBlob(
      withQuery(`/projects/${projectId}/visibility/accuracy/claims/export`, definedQuery(params)),
      options,
    ),
  getAds: async (
    projectId: string,
    params: {
      audit_id?: string;
      audit_ids?: string[];
      engine?: string;
      topic?: string;
      cohort?: string;
      cursor?: string;
    },
    options?: ApiRequestOptions,
  ) =>
    expecting(visibilityAdsResponseSchema, 'visibility.getAds').get(
      withQuery(`/projects/${projectId}/visibility/ads`, definedQuery(params)),
      options,
    ),
  getFanoutSummary: async (
    projectId: string,
    params: {
      audit_id?: string;
      audit_ids?: string[];
      engine?: string;
      topic?: string;
      cohort?: string;
      prompt_id?: string;
      outcome?: string;
      competitor?: string;
      domain?: string;
      url?: string;
      search?: string;
      order?: 'top' | 'rising' | 'falling';
      limit?: number;
      cursor?: string;
      query?: string;
    },
    options?: ApiRequestOptions,
  ) =>
    expecting(visibilityFanoutSummarySchema, 'visibility.getFanoutSummary').get(
      withQuery(`/projects/${projectId}/visibility/fanout`, definedQuery(params)),
      options,
    ),
  getSources: async (
    projectId: string,
    params: SourceSelectionParams & {
      baseline_audit_ids?: string[];
      domain?: string;
      source_type?: string;
      standing?: 'gap';
      dimension?: 'domain' | 'url';
      cursor?: string;
      as_of?: string;
      limit?: number;
    },
    options?: ApiRequestOptions,
  ) =>
    expecting(visibilitySourcesSchema, 'visibility.getSources').get(
      withQuery(`/projects/${projectId}/visibility/sources`, definedQuery(params)),
      options,
    ),
  getSurfaceRates: async (
    projectId: string,
    params: {
      engine: string;
      audit_id?: string;
      audit_ids?: string[];
      cohort?: string;
    },
    options?: ApiRequestOptions,
  ) =>
    expecting(surfaceRatesSchema, 'visibility.getSurfaceRates').get(
      withQuery(`/projects/${projectId}/visibility/surface-rates`, definedQuery(params)),
      options,
    ),
  getSourceSeries: async (
    projectId: string,
    params: SourceSelectionParams & {
      dimension?: 'domain' | 'url';
      granularity?: string;
      domain?: string;
      url?: string;
      source_type?: string;
      limit?: number;
    },
    options?: ApiRequestOptions,
  ) =>
    expecting(visibilitySourceSeriesSchema, 'visibility.getSourceSeries').get(
      withQuery(`/projects/${projectId}/visibility/sources/series`, definedQuery(params)),
      options,
    ),
  getSourceNearMisses: async (
    projectId: string,
    params: SourceSelectionParams & { limit?: number },
    options?: ApiRequestOptions,
  ) =>
    expecting(visibilitySourceNearMissesSchema, 'visibility.getSourceNearMisses').get(
      withQuery(`/projects/${projectId}/visibility/sources/near-misses`, definedQuery(params)),
      options,
    ),
  getSourceMovers: async (
    projectId: string,
    params: {
      audit_id?: string;
      audit_ids?: string[];
      baseline_audit_ids?: string[];
      engine?: string;
      topic?: string;
      cohort?: string;
      dimension?: 'domain' | 'url';
      limit?: number;
    },
    options?: ApiRequestOptions,
  ) =>
    expecting(visibilitySourceMoversSchema, 'visibility.getSourceMovers').get(
      withQuery(`/projects/${projectId}/visibility/sources/movers`, definedQuery(params)),
      options,
    ),
  getSourceUrl: async (
    projectId: string,
    params: SourceSelectionParams & { url: string },
    options?: ApiRequestOptions,
  ) =>
    expecting(visibilitySourceUrlSchema, 'visibility.getSourceUrl').get(
      withQuery(`/projects/${projectId}/visibility/sources/url`, definedQuery(params)),
      options,
    ),
  getMarketVisibility: async (
    projectId: string,
    params: { cohort?: string; topic?: string; persona?: string },
    options?: ApiRequestOptions,
  ) =>
    expecting(visibilityMarketsSchema, 'visibility.getMarketVisibility').get(
      withQuery(`/projects/${projectId}/visibility/markets`, definedQuery(params)),
      options,
    ),
  getVisibilityTopics: async (
    projectId: string,
    params: Omit<ProjectVisibilityParams, 'baseline_id' | 'topic'>,
    options?: ApiRequestOptions,
  ) => {
    const path = withQuery(`/projects/${projectId}/visibility/topics`, definedQuery(params));
    return expecting(visibilityTopicsSchema, 'visibility.getVisibilityTopics').get(path, options);
  },
  getVisibilityPersonas: async (projectId: string, options?: ApiRequestOptions) =>
    expecting(visibilityPersonasSchema, 'visibility.getVisibilityPersonas').get(
      `/projects/${projectId}/visibility/personas`,
      options,
    ),
  getVisibilityMatrix: async (
    projectId: string,
    params: Omit<ProjectVisibilityParams, 'baseline_id'>,
    options?: ApiRequestOptions,
  ) => {
    const path = withQuery(`/projects/${projectId}/visibility/matrix`, definedQuery(params));
    return expecting(visibilityMatrixSchema, 'visibility.getVisibilityMatrix').get(path, options);
  },
  getProjectVisibility: async (
    projectId: string,
    params?: ProjectVisibilityParams,
    options?: ApiRequestOptions,
  ) => {
    const path = withQuery(`/projects/${projectId}/visibility`, definedQuery(params));
    return expecting(visibilitySchema, 'visibility.getProjectVisibility').get(path, options);
  },

  getVisibilityTrends: async (
    projectId: string,
    params?: VisibilityTrendParams,
    options?: ApiRequestOptions,
  ): Promise<VisibilityTrendPoint[]> => {
    const path = withQuery(`/projects/${projectId}/visibility/trends`, definedQuery(params));
    return expecting(visibilityTrendListSchema, 'visibility.getVisibilityTrends').get(
      path,
      options,
    );
  },

  getVisibilityEvidence: async (
    projectId: string,
    params?: VisibilityEvidenceParams,
    options?: ApiRequestOptions,
  ): Promise<VisibilityEvidenceResponse> => {
    const path = withQuery(`/projects/${projectId}/visibility/evidence`, definedQuery(params));
    return expecting(visibilityEvidenceResponseSchema, 'visibility.getVisibilityEvidence').get(
      path,
      options,
    );
  },
  getPromptMetrics: async (
    {
      projectId,
      auditId,
      filters,
    }: Readonly<{
      projectId: string;
      auditId?: string;
      filters?: {
        engine?: string;
        cohort?: string;
        baseline_id?: string;
        audit_ids?: string[];
        baseline_audit_ids?: string[];
        latest?: 'run' | 'prompt';
      };
    }>,
    options?: ApiRequestOptions,
  ): Promise<PromptMetricItem[]> => {
    const path = withQuery(
      `/projects/${projectId}/visibility/prompts`,
      definedQuery({ audit_id: auditId, ...filters }),
    );
    return expecting(promptMetricListSchema, 'visibility.getPromptMetrics').get(path, options);
  },
  getPromptHistory: async (
    {
      projectId,
      promptId,
      params,
    }: Readonly<{
      projectId: string;
      promptId: string;
      params: { market?: string; engine?: string };
    }>,
    options?: ApiRequestOptions,
  ): Promise<PromptHistory> => {
    const path = withQuery(
      `/projects/${projectId}/visibility/prompts/${promptId}/history`,
      definedQuery(params),
    );
    return expecting(promptHistorySchema, 'visibility.getPromptHistory').get(path, options);
  },
  listCompetitorSuggestions: async (
    projectId: string,
    options?: ApiRequestOptions,
  ): Promise<ObservedCompetitor[]> =>
    expecting(observedCompetitorListSchema, 'visibility.listCompetitorSuggestions').get(
      `/projects/${projectId}/competitor-suggestions`,
      options,
    ),
  acceptCompetitorSuggestion: async (
    projectId: string,
    candidateId: string,
    options?: ApiRequestOptions,
  ): Promise<Competitor> =>
    expecting(competitorSchema, 'visibility.acceptCompetitorSuggestion').post(
      `/projects/${projectId}/competitor-suggestions/${candidateId}/accept`,
      undefined,
      options,
    ),
  rejectCompetitorSuggestion: async (
    projectId: string,
    candidateId: string,
    options?: ApiRequestOptions,
  ): Promise<ObservedCompetitor> =>
    expecting(observedCompetitorSchema, 'visibility.rejectCompetitorSuggestion').post(
      `/projects/${projectId}/competitor-suggestions/${candidateId}/reject`,
      undefined,
      options,
    ),
};
