/**
 * Opportunities domain endpoints + query/mutation options.
 *
 * Owns transport for the Opportunities slice: the priority-sorted keyset
 * catalog, the row detail and the shared queue order. Workflow status and implementation declarations belong to Actions
 * (`lib/api/actions.ts`). Every JSON response passes through `strictValidate`
 * (fail loud on any drift — the backend is the source of truth). All paths are relative
 * `/api/v1` (same-origin proxy) and every read accepts an
 * `AbortSignal` via `ApiRequestOptions`.
 */

import { type ApiRequestOptions } from './client';
import { expecting } from './request';
import { opportunitiesPageSchema } from '@citeladder/contracts/opportunities';
import { definedQuery, withQuery } from './shared';

export type OpportunitiesParams = {
  cursor?: string;
  limit?: number;
  type?: string;
  severity?: string;
  status?: string;
  rule_id?: string;
  min_priority?: number;
};

export const opportunitiesApi = {
  list: async (projectId: string, params?: OpportunitiesParams, options?: ApiRequestOptions) => {
    const path = withQuery(`/projects/${projectId}/opportunities`, definedQuery(params));
    return expecting(opportunitiesPageSchema, 'opportunities.list').get(path, options);
  },
};
