/**
 * Site Health domain endpoints (F2); its query and mutation descriptors live in
 * `site-health-queries.ts`.
 *
 * Owns transport for the Site Health slice: crawl create/list/
 * get/cancel, progressive keyset inventory, the persistent monitored set,
 * analyzed pages, issues, events, per-URL rerun, and same-origin export/stream
 * URLs. Every JSON response passes through `strictValidate` (fail loud on any
 * drift). All paths are relative `/api/v1` (same-origin proxy)
 * and every read accepts an `AbortSignal` via `ApiRequestOptions`.
 *
 * The frontend never invents a discovered total: count-bearing fields the
 * backend redacts arrive `null`/absent and are validated as such.
 */
import { API_BASE_URL } from '@/lib/config/operational';
import { type ApiRequestOptions } from './client';
import { expecting } from './request';
import { noteNewestStart } from './start-request';
import type { queryKeys } from './query-keys';
import {
  aeoReadinessSchema,
  architectureSchema,
  changeSummarySchema,
  changesPageSchema,
  crawlBudgetsSchema,
  crawlScheduleSchema,
  inventoryPageSchema,
  issueFixesSchema,
  issueFixProgressSchema,
  issueHistoryPageSchema,
  issueRerunResponseSchema,
  metaSuggestionRequestResponseSchema,
  metaSuggestionsSchema,
  pageDetailSchema,
  pagesPageSchema,
  rerunPageResponseSchema,
  siteCrawlListPageSchema,
  siteCrawlSchema,
  siteHealthDashboardSchema,
  siteHealthOverviewSchema,
  siteIssueDetailSchema,
  siteIssuesPageSchema,
  robotsHistoryPageSchema,
} from '@citeladder/contracts/site-health';
import type {
  CrawlScheduleUpdateRequest,
  MetaSuggestionGenerateRequest,
  SiteCrawlCreateRequest,
} from '@citeladder/contracts/site-health-requests';
import { definedQuery, withQuery } from './shared';
import type { IssueSection, IssueSort } from '@citeladder/contracts';

export type StartCrawlInput = SiteCrawlCreateRequest;

export type InventoryParams = {
  cursor?: string;
  limit?: number;
  query?: string;
  status?: string;
  monitored?: boolean;
  page_kind?: string;
};

export type CrawlListParams = { project_id: string; limit?: number; cursor?: string };
export type PagesSort = 'status' | 'url' | 'inbound' | 'main_content_inbound';
export type PageScoreRole = 'web_fundamentals' | 'aeo_readiness';
export type PageFilterParams = {
  status?: string;
  monitored?: boolean;
  page_kind?: string;
  query?: string;
  sort?: PagesSort;
  rule?: string;
  with_issues?: boolean;
  indexable?: boolean;
  score_role?: PageScoreRole;
  max_score?: number;
};
export type PagesParams = PageFilterParams & { cursor?: string; limit?: number };
export type ChangesPageRequest = Parameters<typeof queryKeys.siteHealth.changes>[1];
export type IssuesParams = {
  cursor?: string;
  limit?: number;
  query?: string;
  severity?: string;
  category?: string;
  dimension?: string;
  rule?: string;
  site_url_id?: string;
  page_kind?: string;
  section?: IssueSection;
  sort?: IssueSort;
};

export type IssueExportParams = Omit<IssuesParams, 'cursor' | 'limit'>;
export type ExportFilters =
  | PageFilterParams
  | IssueExportParams
  | { group_id: string; site_url_ids?: string };
export type ExportFormat = 'csv' | 'md';
export type ExportView = 'pages' | 'issues' | 'issue';

export type IssueDetailParams = Pick<IssuesParams, 'cursor' | 'limit' | 'page_kind'>;
export type IssueHistoryParams = Pick<IssuesParams, 'cursor' | 'limit'>;
export type RobotsPage = Pick<IssuesParams, 'cursor' | 'limit'>;

export const siteHealthApi = {
  getRobotsHistory: async (projectId: string, page: RobotsPage, options?: ApiRequestOptions) =>
    expecting(robotsHistoryPageSchema, 'siteHealth.getRobotsHistory').get(
      withQuery(`/projects/${projectId}/site-health/robots-history`, definedQuery(page)),
      options,
    ),
  createCrawl: async (input: StartCrawlInput, options?: ApiRequestOptions) =>
    expecting(siteCrawlSchema, 'siteHealth.createCrawl').start('/site-crawls', input, options),
  listCrawls: async (params: CrawlListParams, options?: ApiRequestOptions) => {
    const path = withQuery('/site-crawls', definedQuery(params));
    return expecting(siteCrawlListPageSchema, 'siteHealth.listCrawls').get(path, options);
  },
  getCrawl: async (crawlId: string, options?: ApiRequestOptions) =>
    expecting(siteCrawlSchema, 'siteHealth.getCrawl').get(`/site-crawls/${crawlId}`, options),
  cancelCrawl: async (crawlId: string, options?: ApiRequestOptions) =>
    expecting(siteCrawlSchema, 'siteHealth.cancelCrawl').post(
      `/site-crawls/${crawlId}/cancel`,
      undefined,
      options,
    ),
  getInventory: async (crawlId: string, params?: InventoryParams, options?: ApiRequestOptions) => {
    const path = withQuery(`/site-crawls/${crawlId}/inventory`, definedQuery(params));
    return expecting(inventoryPageSchema, 'siteHealth.getInventory').get(path, options);
  },
  getCrawlBudgets: async (projectId: string, options?: ApiRequestOptions) =>
    expecting(crawlBudgetsSchema, 'siteHealth.getCrawlBudgets').get(
      `/projects/${projectId}/crawl-budgets`,
      options,
    ),
  getCrawlSchedule: async (projectId: string, options?: ApiRequestOptions) =>
    expecting(crawlScheduleSchema, 'siteHealth.getCrawlSchedule').get(
      `/projects/${projectId}/crawl-schedule`,
      options,
    ),
  updateCrawlSchedule: async (
    projectId: string,
    input: CrawlScheduleUpdateRequest,
    options?: ApiRequestOptions,
  ) =>
    expecting(crawlScheduleSchema, 'siteHealth.updateCrawlSchedule').put(
      `/projects/${projectId}/crawl-schedule`,
      input,
      options,
    ),
  getPages: async (crawlId: string, params?: PagesParams, options?: ApiRequestOptions) => {
    const path = withQuery(`/site-crawls/${crawlId}/pages`, definedQuery(params));
    return expecting(pagesPageSchema, 'siteHealth.getPages').get(path, options);
  },
  getPage: async (crawlId: string, siteUrlId: string, options?: ApiRequestOptions) =>
    expecting(pageDetailSchema, 'siteHealth.getPage').get(
      `/site-crawls/${crawlId}/pages/${siteUrlId}`,
      options,
    ),
  rerunPage: async (crawlId: string, siteUrlId: string, options?: ApiRequestOptions) =>
    expecting(rerunPageResponseSchema, 'siteHealth.rerunPage').start(
      `/site-crawls/${crawlId}/pages/${siteUrlId}/rerun`,
      undefined,
      options,
    ),
  getIssues: async (crawlId: string, params?: IssuesParams, options?: ApiRequestOptions) => {
    const path = withQuery(`/site-crawls/${crawlId}/issues`, definedQuery(params));
    return expecting(siteIssuesPageSchema, 'siteHealth.getIssues').get(path, options);
  },
  getIssue: async (
    {
      crawlId,
      groupId,
      params,
    }: Readonly<{ crawlId: string; groupId: string; params?: IssueDetailParams }>,
    options?: ApiRequestOptions,
  ) => {
    const path = withQuery(`/site-crawls/${crawlId}/issues/${groupId}`, definedQuery(params));
    return expecting(siteIssueDetailSchema, 'siteHealth.getIssue').get(path, options);
  },
  getMetaSuggestions: async (
    crawlId: string,
    query: Readonly<{ groupId: string; siteUrlIds: readonly string[] }>,
    options?: ApiRequestOptions,
  ) => {
    const path = withQuery(
      `/site-crawls/${crawlId}/issues/${query.groupId}/meta-suggestions`,
      definedQuery({ site_url_ids: query.siteUrlIds.join(',') }),
    );
    return expecting(metaSuggestionsSchema, 'siteHealth.getMetaSuggestions').get(path, options);
  },
  requestMetaSuggestions: async (
    crawlId: string,
    { groupId, body }: Readonly<{ groupId: string; body: MetaSuggestionGenerateRequest }>,
    options?: ApiRequestOptions,
  ) =>
    expecting(metaSuggestionRequestResponseSchema, 'siteHealth.requestMetaSuggestions').start(
      `/site-crawls/${crawlId}/issues/${groupId}/meta-suggestions`,
      body,
      options,
    ),
  getIssueFixes: async (crawlId: string, options?: ApiRequestOptions) =>
    expecting(issueFixesSchema, 'siteHealth.getIssueFixes').get(
      `/site-crawls/${crawlId}/issue-fixes`,
      options,
    ),
  markIssueFixed: async (crawlId: string, groupId: string, options?: ApiRequestOptions) =>
    expecting(issueFixProgressSchema, 'siteHealth.markIssueFixed').post(
      `/site-crawls/${crawlId}/issues/${groupId}/mark-fixed`,
      undefined,
      options,
    ),
  rerunIssue: async (crawlId: string, groupId: string, options?: ApiRequestOptions) =>
    expecting(issueRerunResponseSchema, 'siteHealth.rerunIssue').start(
      `/site-crawls/${crawlId}/issues/${groupId}/rerun`,
      undefined,
      options,
    ),
  getIssueHistory: async (
    {
      crawlId,
      siteUrlId,
      params,
    }: Readonly<{ crawlId: string; siteUrlId: string; params?: IssueHistoryParams }>,
    options?: ApiRequestOptions,
  ) => {
    const path = withQuery(
      `/site-crawls/${crawlId}/pages/${siteUrlId}/issue-history`,
      definedQuery(params),
    );
    return expecting(issueHistoryPageSchema, 'siteHealth.getIssueHistory').get(path, options);
  },
  getDashboard: async (projectId: string, crawlId?: string, options?: ApiRequestOptions) => {
    const path = withQuery(
      `/projects/${projectId}/site-health`,
      definedQuery({ crawl_id: crawlId }),
    );
    const dashboard = await expecting(siteHealthDashboardSchema, 'siteHealth.getDashboard').get(
      path,
      options,
    );
    if (crawlId === undefined)
      noteNewestStart(
        { path: '/site-crawls', projectId, workspaceId: options?.workspaceId },
        dashboard.crawl?.id ?? 'none',
      );
    return dashboard;
  },
  getAeoReadiness: async (projectId: string, crawlId?: string, options?: ApiRequestOptions) => {
    const path = withQuery(
      `/projects/${projectId}/site-health/aeo-readiness`,
      definedQuery({ crawl_id: crawlId }),
    );
    return expecting(aeoReadinessSchema, 'siteHealth.getAeoReadiness').get(path, options);
  },
  getOverview: async (projectId: string, crawlId?: string, options?: ApiRequestOptions) => {
    const path = withQuery(
      `/projects/${projectId}/site-health/overview`,
      definedQuery({ crawl_id: crawlId }),
    );
    return expecting(siteHealthOverviewSchema, 'siteHealth.getOverview').get(path, options);
  },
  getArchitecture: async (projectId: string, crawlId?: string, options?: ApiRequestOptions) => {
    const path = withQuery(
      `/projects/${projectId}/site-health/architecture`,
      definedQuery({ crawl_id: crawlId }),
    );
    return expecting(architectureSchema, 'siteHealth.getArchitecture').get(path, options);
  },
  getChangesSummary: async (projectId: string, options?: ApiRequestOptions) =>
    expecting(changeSummarySchema, 'siteHealth.getChangesSummary').get(
      `/projects/${projectId}/site-health/changes/summary`,
      options,
    ),
  getChanges: async (
    {
      projectId,
      crawlAId,
      crawlBId,
      cursor,
      limit,
    }: Readonly<{
      projectId: string;
      crawlAId: string;
      crawlBId: string;
      cursor?: string;
      limit?: number;
    }>,
    options?: ApiRequestOptions,
  ) => {
    const path = withQuery(
      `/projects/${projectId}/site-health/changes`,
      definedQuery({ crawl_a_id: crawlAId, crawl_b_id: crawlBId, limit, cursor }),
    );
    return expecting(changesPageSchema, 'siteHealth.getChanges').get(path, options);
  },
  eventsUrl: (crawlId: string) => `${API_BASE_URL}/site-crawls/${crawlId}/events?stream=true`,
  exportUrl: ({
    crawlId,
    format,
    view,
    filters = {},
  }: Readonly<{
    crawlId: string;
    format: ExportFormat;
    view: ExportView;
    filters?: ExportFilters;
  }>) =>
    withQuery(
      `${API_BASE_URL}/site-crawls/${crawlId}/export.${format}`,
      definedQuery({ view, ...filters }),
    ),
};
