import {
  latestCrawlIssuesPageSchema,
  latestCrawlPagesPageSchema,
} from '@citeladder/contracts/site-health';
import { queryOptions } from '@tanstack/react-query';

import { type ApiRequestOptions } from './client';
import { expecting } from './request';
import { queryKeys } from './query-keys';
import type { ProjectScope } from './query-keys/scope';
import { definedQuery, withQuery } from './shared';
import type { IssuesParams, PagesParams } from './site-health';

const latestCrawlApi = {
  issues: async (projectId: string, params: IssuesParams, options?: ApiRequestOptions) => {
    const path = withQuery(`/projects/${projectId}/site-health/issues`, definedQuery(params));
    return expecting(latestCrawlIssuesPageSchema, 'siteHealth.latestCrawlIssues').get(
      path,
      options,
    );
  },
  pages: async (projectId: string, params: PagesParams, options?: ApiRequestOptions) => {
    const path = withQuery(`/projects/${projectId}/site-health/pages`, definedQuery(params));
    return expecting(latestCrawlPagesPageSchema, 'siteHealth.latestCrawlPages').get(path, options);
  },
};

export const latestCrawlQueries = {
  pages: (scope: ProjectScope, params: PagesParams) =>
    queryOptions({
      queryKey: queryKeys.siteHealth.latestCrawlPages(scope, params),
      queryFn: ({ signal }) =>
        latestCrawlApi.pages(scope.projectId, params, { signal, workspaceId: scope.workspaceId }),
    }),
  issues: (scope: ProjectScope, params: IssuesParams) =>
    queryOptions({
      queryKey: queryKeys.siteHealth.latestCrawlIssues(scope, params),
      queryFn: ({ signal }) =>
        latestCrawlApi.issues(scope.projectId, params, { signal, workspaceId: scope.workspaceId }),
    }),
};
