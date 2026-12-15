import type { QueryClient } from '@tanstack/react-query';

import { readFromIntent, warmQuery } from '@/lib/api/query-client';
import { findAppRoute, type AppRoutePath } from '@/lib/navigation/app-routes';
import { preloadRouteChunk } from '@/lib/navigation/route-chunks';

export type ProjectScope = { projectId: string; workspaceId: string };

type WarmContext = Readonly<{ client: QueryClient; scope: ProjectScope; search: URLSearchParams }>;

type Warm<M> = (modules: M, context: WarmContext) => void | Promise<void>;

type RouteReads = Readonly<{
  load: () => Promise<unknown>;
  prefetch: (client: QueryClient, scope: ProjectScope, search: URLSearchParams) => Promise<void>;
}>;

function routeReads<M>(load: () => Promise<M>, warm: Warm<M>): RouteReads {
  return {
    load,
    prefetch: async (client, scope, search) => warm(await load(), { client, scope, search }),
  };
}

const opensOn = (search: URLSearchParams, defaultTab: string) =>
  (search.get('tab') ?? defaultTab) === defaultTab;

const visibilitySelection = () =>
  Promise.all([
    import('@/lib/visibility/use-visibility-runs'),
    import('@/lib/api/visibility'),
    import('@/lib/api/visibility-queries'),
    import('@/lib/api/projects'),
  ]);

function warmVisibilitySelection(
  [
    { warmBrandRuns },
    { INITIAL_VISIBILITY_PARAMS },
    { visibilityQueries },
    { projectQueries },
  ]: Awaited<ReturnType<typeof visibilitySelection>>,
  { client, scope }: WarmContext,
): void {
  warmBrandRuns(client, scope);
  warmQuery(client, projectQueries.markets(scope));
  warmQuery(client, visibilityQueries.project(scope, INITIAL_VISIBILITY_PARAMS));
}

const visibilityReads = routeReads(
  () => Promise.all([visibilitySelection(), import('@/lib/visibility/source-reads')]),
  ([selection, { warmSourceTab }], context) => {
    warmVisibilitySelection(selection, context);
    warmSourceTab(context.client, context.scope, context.search.get('tab'));
  },
);

const insightsReads = routeReads(
  () => Promise.all([visibilitySelection(), import('@/lib/visibility/trends')]),
  ([selection, trends], context) => {
    warmVisibilitySelection(selection, context);
    const [, { INITIAL_VISIBILITY_PARAMS }, { visibilityQueries }] = selection;
    const { client, scope } = context;
    warmQuery(client, visibilityQueries.topics(scope, INITIAL_VISIBILITY_PARAMS));
    warmQuery(client, visibilityQueries.matrix(scope, INITIAL_VISIBILITY_PARAMS));
    warmQuery(
      client,
      visibilityQueries.trends(scope, {
        from: trends.rangeToFrom(trends.DEFAULT_TREND_RANGE),
        to: trends.rangeTo(),
        granularity: 'run',
        cohort: 'core',
      }),
    );
  },
);

const webAnalyticsReads = routeReads(
  () => Promise.all([import('@/lib/api/web-analytics'), import('@/lib/web-analytics/views')]),
  ([{ webAnalyticsQueries }, { DEFAULT_WEB_ANALYTICS_RANGE, WEB_ANALYTICS_RANGES }], context) => {
    const asked = context.search.get('range');
    const range =
      WEB_ANALYTICS_RANGES.find((option) => option.value === asked)?.value ??
      DEFAULT_WEB_ANALYTICS_RANGE;
    warmQuery(
      context.client,
      webAnalyticsQueries.report(context.scope, range, context.search.get('channel')),
    );
  },
);

const ROUTE_READS: Readonly<Partial<Record<AppRoutePath, RouteReads>>> = {
  '/projects': routeReads(
    () =>
      Promise.all([
        import('@/lib/api/project-knowledge'),
        import('@/lib/overview/overview-queries'),
      ]),
    warmOverview,
  ),
  '/site': routeReads(
    () =>
      Promise.all([
        import('@/lib/api/site-health-queries'),
        import('@/lib/api/site-health-latest-crawl'),
        import('@/lib/site-health/use-site-health-screen'),
        import('@/lib/site-health/status'),
      ]),
    warmSiteHealth,
  ),
  '/aeo-readiness': routeReads(
    () => import('@/lib/api/site-health-queries'),
    ({ siteHealthQueries }, { client, scope }) => {
      warmQuery(client, siteHealthQueries.dashboard(scope));
      warmQuery(client, siteHealthQueries.aeoReadiness(scope));
    },
  ),
  '/issues': routeReads(
    () =>
      Promise.all([
        import('@/lib/api/site-health-queries'),
        import('@/lib/api/site-health-latest-crawl'),
        import('@/lib/site-health/issue-filters'),
      ]),
    warmIssues,
  ),
  '/pages': routeReads(
    () => import('@/lib/api/ai-traffic'),
    ({ aiTrafficQueries }, { client, scope }) => warmQuery(client, aiTrafficQueries.sources(scope)),
  ),
  '/performance': routeReads(
    () => Promise.all([import('@/lib/api/performance'), import('@/lib/performance/performance')]),
    ([{ performanceQueries }, { INITIAL_DASHBOARD_PARAMS }], { client, scope }) =>
      warmQuery(client, performanceQueries.dashboard(scope, INITIAL_DASHBOARD_PARAMS)),
  ),
  '/search-intelligence': routeReads(
    () => Promise.all([import('@/lib/api/demand'), import('@/lib/api/search-intelligence')]),
    ([{ demandQueries }, { searchIntelligenceQueries }], { client, scope, search }) => {
      if (opensOn(search, 'demand')) warmQuery(client, demandQueries.latest(scope));
      else warmQuery(client, searchIntelligenceQueries.readiness(scope));
    },
  ),
  '/rank-tracking': routeReads(
    () => import('@/lib/api/rank-tracking'),
    ({ rankQueries }, { client, scope }) => warmQuery(client, rankQueries.read(scope)),
  ),
  '/products': routeReads(
    () => Promise.all([import('@/lib/api/commerce'), import('@/lib/products/product-filters')]),
    ([{ commerceQueries }, { DEFAULT_PRODUCT_FILTERS, productSearch }], { client, scope }) => {
      warmQuery(client, commerceQueries.catalog(scope));
      warmQuery(
        client,
        commerceQueries.products(scope, productSearch(DEFAULT_PRODUCT_FILTERS), null),
      );
    },
  ),
  '/products/overview': routeReads(
    () => Promise.all([import('@/lib/api/commerce'), import('@/lib/products/product-filters')]),
    ([{ commerceQueries }, { DEFAULT_OVERVIEW_FILTERS, overviewSearch }], { client, scope }) => {
      warmQuery(client, commerceQueries.catalog(scope));
      warmQuery(client, commerceQueries.overview(scope, overviewSearch(DEFAULT_OVERVIEW_FILTERS)));
    },
  ),
  '/marketplaces': routeReads(
    () => Promise.all([import('@/lib/api/commerce'), import('@/lib/products/product-filters')]),
    ([{ commerceQueries }, { DEFAULT_OVERVIEW_FILTERS, overviewSearch }], { client, scope }) => {
      const search = overviewSearch(DEFAULT_OVERVIEW_FILTERS);
      warmQuery(client, commerceQueries.marketplaces(scope, search));
      warmQuery(client, commerceQueries.overview(scope, search));
    },
  ),
  '/agent': routeReads(
    () => import('@/lib/api/actions'),
    ({ actionsQueries }, { client, scope }) => warmQuery(client, actionsQueries.list(scope)),
  ),
  '/actions': routeReads(
    () => import('@/lib/api/actions'),
    ({ actionsQueries, DEFAULT_ACTION_TREE }, { client, scope }) =>
      warmQuery(client, actionsQueries.tree(scope, DEFAULT_ACTION_TREE)),
  ),
  '/agent/skills': routeReads(
    () => import('@/lib/api/agent'),
    ({ agentQueries }, { client, scope: { workspaceId } }) =>
      warmQuery(client, agentQueries.skills(workspaceId)),
  ),
  '/agent/context': routeReads(
    () => import('@/lib/api/project-knowledge'),
    ({ projectKnowledgeQueries }, { client, scope }) => {
      warmQuery(client, projectKnowledgeQueries.brandProfile(scope));
      warmQuery(client, projectKnowledgeQueries.brandFacts(scope));
    },
  ),
  '/prompts': routeReads(
    () =>
      Promise.all([
        import('@/lib/api/prompts'),
        import('@/lib/api/topics'),
        import('@/lib/api/visibility-queries'),
        import('@/lib/prompts/prompt-sets'),
      ]),
    warmPrompts,
  ),
  '/prompts/build': routeReads(
    () => Promise.all([import('@/lib/api/project-knowledge'), import('@/lib/api/prompts')]),
    ([{ projectKnowledgeQueries }, { promptsQueries }], { client, scope }) => {
      warmQuery(client, projectKnowledgeQueries.brandProfile(scope));
      warmQuery(client, projectKnowledgeQueries.businessMap(scope));
      warmQuery(client, promptsQueries.sets(scope));
    },
  ),
  '/visibility': visibilityReads,
  '/insights': insightsReads,
  '/competitors': routeReads(visibilitySelection, warmVisibilitySelection),
  '/perception': routeReads(
    () =>
      Promise.all([
        visibilitySelection(),
        import('@/lib/visibility/trends'),
        import('@/lib/api/project-knowledge'),
      ]),
    (
      [
        [{ warmBrandRuns }, , { visibilityQueries }, { projectQueries }],
        trends,
        { projectKnowledgeQueries },
      ],
      { client, scope, search },
    ) => {
      warmQuery(client, projectKnowledgeQueries.brandFacts(scope));
      warmBrandRuns(client, scope);
      warmQuery(client, projectQueries.markets(scope));
      const window = {
        cohort: 'core' as const,
        from: trends.rangeToFrom(trends.DEFAULT_TREND_RANGE),
        to: trends.rangeTo(),
      };
      warmQuery(client, visibilityQueries.project(scope, { ...window, selection_mode: 'range' }));
      if (opensOn(search, 'brand')) warmQuery(client, visibilityQueries.perception(scope, window));
    },
  ),
  '/runs': routeReads(
    () => import('@/lib/api/runs'),
    ({ runsQueries, RUNS_SCREEN_PARAMS }, { client, scope }) =>
      warmQuery(client, runsQueries.list(scope, RUNS_SCREEN_PARAMS)),
  ),
  '/web-analytics': webAnalyticsReads,
  '/web-analytics/sources': webAnalyticsReads,
  '/web-analytics/geography': webAnalyticsReads,
  '/web-analytics/systems': webAnalyticsReads,
  '/ai-traffic': routeReads(
    () => Promise.all([import('@/lib/api/ai-traffic'), import('@/lib/config/crawl-logs')]),
    ([{ aiTrafficQueries }, { TRAFFIC_RANGES }], { client, scope, search }) => {
      const range = TRAFFIC_RANGES[0].value;
      warmQuery(client, aiTrafficQueries.sources(scope));
      if (!opensOn(search, 'overview')) return;
      warmQuery(client, aiTrafficQueries.overview(scope, { range }));
      warmQuery(client, aiTrafficQueries.insights(scope, range));
    },
  ),
  '/settings': routeReads(
    () => Promise.all([import('@/lib/api/providers'), import('@/lib/api/integrations')]),
    warmSettings,
  ),
};

function warmSettings(
  [{ providerQueries }, { integrationsQueries }]: [
    typeof import('@/lib/api/providers'),
    typeof import('@/lib/api/integrations'),
  ],
  { client, scope: { workspaceId }, search }: WarmContext,
) {
  warmQuery(client, providerQueries.catalog());
  warmQuery(client, providerQueries.connections(workspaceId));
  warmQuery(client, providerQueries.states(workspaceId));
  const tab = search.get('tab');
  if (tab === 'integrations') warmQuery(client, integrationsQueries.connections(workspaceId));
}

async function warmPrompts(
  [{ promptsQueries }, { topicsQueries }, { visibilityQueries }, { mainPromptSet }]: [
    typeof import('@/lib/api/prompts'),
    typeof import('@/lib/api/topics'),
    typeof import('@/lib/api/visibility-queries'),
    typeof import('@/lib/prompts/prompt-sets'),
  ],
  { client, scope }: WarmContext,
) {
  const sets = promptsQueries.sets(scope);
  warmQuery(client, sets);
  warmQuery(client, topicsQueries.list(scope));
  warmQuery(client, visibilityQueries.latestPerPrompt(scope));
  const main = mainPromptSet((await readFromIntent(client, sets))?.prompt_sets ?? []);
  if (main) warmQuery(client, promptsQueries.candidates(scope, main.id));
}

function warmOverview(
  [{ projectKnowledgeQueries }, overview]: [
    typeof import('@/lib/api/project-knowledge'),
    typeof import('@/lib/overview/overview-queries'),
  ],
  { client, scope }: WarmContext,
) {
  warmQuery(client, projectKnowledgeQueries.commandCenter(scope));
  overview.warmOverview(client, { id: scope.projectId, workspace_id: scope.workspaceId });
}

async function warmSiteHealth(
  [{ siteHealthQueries }, { latestCrawlQueries }, screen, { CRAWL_STATES }]: [
    typeof import('@/lib/api/site-health-queries'),
    typeof import('@/lib/api/site-health-latest-crawl'),
    typeof import('@/lib/site-health/use-site-health-screen'),
    typeof import('@/lib/site-health/status'),
  ],
  { client, scope }: WarmContext,
) {
  const { workspaceId } = scope;
  const dashboard = siteHealthQueries.dashboard(scope);
  const cached = client.getQueryData(dashboard.queryKey);
  warmQuery(client, dashboard);
  if (cached) {
    const preview = screen.pagePreviewQuery(workspaceId, cached);
    if (preview) warmQuery(client, preview);
    return;
  }
  const params = screen.monitoredPagePreviewParams(false);
  const latest = await readFromIntent(client, latestCrawlQueries.pages(scope, params));
  if (!latest) return;
  const { crawl_id: crawlId, crawl_status: status, ...page } = latest;
  const key = siteHealthQueries.pages(workspaceId, crawlId, params).queryKey;
  if (!CRAWL_STATES[status].active && client.getQueryData(key) === undefined)
    client.setQueryData(key, page);
}

async function warmIssues(
  [{ siteHealthQueries }, { latestCrawlQueries }, { emptyIssueFilters, issueCatalogParams }]: [
    typeof import('@/lib/api/site-health-queries'),
    typeof import('@/lib/api/site-health-latest-crawl'),
    typeof import('@/lib/site-health/issue-filters'),
  ],
  { client, scope }: WarmContext,
) {
  const { workspaceId } = scope;
  const dashboard = siteHealthQueries.dashboard(scope);
  const cachedCrawlId = client.getQueryData(dashboard.queryKey)?.crawl?.id;
  warmQuery(client, dashboard);
  const params = { ...issueCatalogParams(emptyIssueFilters, null), section: undefined };
  if (cachedCrawlId) {
    warmQuery(client, siteHealthQueries.issues(workspaceId, cachedCrawlId, params));
    return;
  }
  const latest = await readFromIntent(client, latestCrawlQueries.issues(scope, params));
  if (!latest) return;
  const { crawl_id: crawlId, ...page } = latest;
  const key = siteHealthQueries.issues(workspaceId, crawlId, params).queryKey;
  if (client.getQueryData(key) === undefined) client.setQueryData(key, page);
}

const shellReads = () => import('@/lib/api/actions');

export function prefetchProjectShell(client: QueryClient, scope: ProjectScope): Promise<void> {
  return shellReads()
    .then(({ actionsQueries }) => warmQuery(client, actionsQueries.list(scope)))
    .catch(() => {});
}

function readsFor(pathname: string): RouteReads | undefined {
  const route = findAppRoute(pathname);
  return route?.path === pathname ? ROUTE_READS[route.path] : undefined;
}

export function preloadRouteReads(href: string): void {
  const { pathname } = new URL(href, 'https://citeladder.local');
  preloadRouteChunk(pathname);
  void shellReads().catch(() => {});
  void readsFor(pathname)
    ?.load()
    .catch(() => {});
}

export function prefetchRoute(
  client: QueryClient,
  href: string,
  project: ProjectScope | null,
): Promise<void> {
  const { pathname, searchParams } = new URL(href, 'https://citeladder.local');
  preloadRouteChunk(pathname);
  const reads = project ? readsFor(pathname) : undefined;
  if (!project || !reads) return Promise.resolve();
  return reads.prefetch(client, project, searchParams).catch(() => {});
}
