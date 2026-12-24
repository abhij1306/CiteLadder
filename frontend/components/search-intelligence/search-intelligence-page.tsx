import { isUnread, StaleNotice } from '@/components/ui/retained-read';
import { useState } from 'react';
import { useMutation, useQuery, type UseQueryResult } from '@tanstack/react-query';

import type { ReactNode } from 'react';

import { DemandPanel, demandControls, useDemand } from '@/components/demand/demand-projection';
import { RESERVED_CONTROLS } from '@/components/layout/page-shell';
import { ReportPage } from '@/components/templates/report-page';
import type { FilterBarProps } from '@/components/ui/filter-bar';
import { SearchIntelligenceCitationMatcher } from '@/components/search-intelligence/search-intelligence-citation-matcher';
import { SearchIntelligenceCollection } from './search-intelligence-collection';
import { useSearchCollection, type SearchCollection } from './search-intelligence-collection-state';
import { SearchIntelligenceReviewDrawer } from '@/components/search-intelligence/search-intelligence-review-drawer';
import { SearchIntelligenceOverview } from '@/components/search-intelligence/search-intelligence-overview';
import { referringLists } from './search-intelligence-format';
import { NoAnalysisYet, NotConnected, UnavailableNotice } from './search-intelligence-availability';
import { Icon } from '@/components/ui/icon';
import { Section, SectionStack } from '@/components/ui/section';
import { ShapeSkeleton } from '@/components/ui/skeleton-block';
import { RunNotice } from './search-intelligence-runs';
import { Button } from '@/components/ui/button';
import { MastheadPrimary } from '@/components/ui/masthead-actions';
import { Drawer } from '@/components/ui/drawer';
import { ProjectLink } from '@/components/ui/project-link';
import type { FilterDefinition } from '@/components/ui/all-filters';
import { savedViewFilters, scopeControls } from './search-intelligence-scope';
import { TabPanel, TabRow, TabsRoot } from '@/components/ui/tabs';
import {
  searchIntelligenceMutations,
  searchIntelligenceQueries,
  type SearchIntelligenceDataset,
  type SearchIntelligenceReadiness,
} from '@/lib/api/search-intelligence';
import type { SearchReviewAction } from '@citeladder/contracts/search-intelligence-requests';
import { RefreshCw, Settings2, Plus } from '@/lib/icons';
import { searchMarketLabel } from '@/lib/config/search-intelligence';
import { pollSearchRun } from '@/lib/search-intelligence/status';
import { SEARCH_INTELLIGENCE_TABS } from '@/lib/search-intelligence/tabs';
import { isOneOf } from '@/lib/utils';
import { stringUrlCodec, useUrlState } from '@/lib/navigation/url-state';
import { useProjectScope } from '@/lib/project/active-project-scope';
import { useWorkspaceCapability } from '@/lib/project/project-context';
import { readErrorProps } from '@/components/ui/notice';
import { StateBlock } from '@/components/ui/state-block';

type PageTab = (typeof SEARCH_INTELLIGENCE_TABS)[number]['value'];
type Tab = Exclude<PageTab, 'demand'>;
const RESEARCH_TABS = SEARCH_INTELLIGENCE_TABS.flatMap(({ value }) =>
  value === 'demand' ? [] : [value],
);
const TAB_CODEC = stringUrlCodec<PageTab>(
  SEARCH_INTELLIGENCE_TABS.map(({ value }) => value),
  'demand',
);
const DEMAND_KEYS = ['view', 'signal', 'page', 'page_size'];
function selectDatasets(
  readiness: SearchIntelligenceReadiness | undefined,
  scope: string,
  market: string,
) {
  const latestDatasets = readiness?.datasets ?? [];
  const offered = readiness?.markets ?? [];
  const scopes = [...new Set(latestDatasets.map((item) => item.research_scope ?? 'exact_host'))];
  const activeScope = isOneOf(scopes, scope) ? scope : scopes[0];
  const markets = [
    ...new Map(
      latestDatasets
        .filter(
          (item) =>
            (item.research_scope ?? 'exact_host') === activeScope && item.location_code !== null,
        )
        .map((item) => [
          `${item.location_code}:${item.language_code}`,
          {
            value: `${item.location_code}:${item.language_code}`,
            label: `${searchMarketLabel(item.location_code, offered)} · ${item.language_code}`,
          },
        ]),
    ).values(),
  ];
  const activeMarket = markets.find((item) => item.value === market)?.value ?? markets[0]?.value;
  const datasets = latestDatasets.filter(
    (item) =>
      (item.research_scope ?? 'exact_host') === activeScope &&
      (item.location_code === null ||
        `${item.location_code}:${item.language_code}` === activeMarket),
  );
  const backlinkFigures = (readiness?.backlink_figures ?? []).filter(
    (item) => item.research_scope === activeScope,
  );
  return { scopes, activeScope, markets, activeMarket, datasets, backlinkFigures };
}

export function SearchIntelligencePage() {
  const [tab, setTab] = useUrlState('tab', TAB_CODEC, { clearKeys: DEMAND_KEYS });
  const demand = useDemand();
  const research = useKeywordResearch({ tab, setTab });
  return (
    <TabsRoot value={tab} onValueChange={setTab}>
      <ReportPage
        actions={<PageActions {...research.actions} />}
        tabs={<TabRow items={SEARCH_INTELLIGENCE_TABS} ariaLabel="Keyword research views" />}
        filters={tab === 'demand' ? demandControls(demand) : research.filters}
      >
        <TabPanel value="demand" box="shrink">
          <SectionStack>
            <DemandPanel demand={demand} />
          </SectionStack>
        </TabPanel>
        {tab === 'demand' ? null : research.body}
        {research.overlays}
      </ReportPage>
    </TabsRoot>
  );
}

function statePanels(render: (tab: Tab) => ReactNode) {
  return RESEARCH_TABS.map((value) => (
    <TabPanel key={value} value={value} box="shrink">
      {render(value)}
    </TabPanel>
  ));
}

function useKeywordResearch({
  tab,
  setTab,
}: Readonly<{ tab: PageTab; setTab: (tab: PageTab) => void }>) {
  const { workspaceId, projectId } = useProjectScope();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [citationOpen, setCitationOpen] = useState(false);
  const [citationOrigin, setCitationOrigin] = useState<string>();
  const [market, setMarket] = useState('');
  const [scope, setScope] = useState('');
  const [action, setAction] = useState<SearchReviewAction>('analysis');
  const requestScope = { workspaceId, projectId };
  const readiness = useQuery({
    ...searchIntelligenceQueries.readiness(requestScope),
    refetchInterval: (query) => pollSearchRun(query.state.data?.latest_run?.status),
  });
  const cancelMutation = useMutation(searchIntelligenceMutations.cancel(requestScope));
  const reviewMutation = useMutation(searchIntelligenceMutations.review(requestScope));
  const confirmMutation = useMutation(searchIntelligenceMutations.confirm(requestScope));
  const openReview = (nextAction: SearchReviewAction) => {
    setAction(nextAction);
    setDrawerOpen(true);
  };
  const actions = useRoleActions({
    openReview,
    cancel: (runId) => cancelMutation.mutate(runId),
    openMatch: (origin) => {
      setCitationOrigin(origin);
      setCitationOpen(true);
    },
  });
  const { scopes, activeScope, markets, activeMarket, datasets, backlinkFigures } = selectDatasets(
    readiness.data,
    scope,
    market,
  );
  const { collection, openComparison } = useSearchCollection({
    tab: tab === 'overview' || tab === 'demand' ? null : tab,
    datasets,
    competitors: readiness.data?.competitors ?? [],
    ownedOrigins: (readiness.data?.owned_targets ?? []).map((target) => target.origin),
  });
  const data = readiness.data;
  const overlays = (
    <>
      <Drawer open={citationOpen} onOpenChange={setCitationOpen} title="Match Visibility citations">
        <SearchIntelligenceCitationMatcher
          key={citationOrigin}
          datasets={datasets}
          targetOrigin={citationOrigin}
          onDerived={() => setCitationOpen(false)}
        />
      </Drawer>
      {data ? (
        <SearchIntelligenceReviewDrawer
          key={`${workspaceId}:${projectId}:${action}:${drawerOpen}`}
          open={drawerOpen}
          action={action}
          readiness={data}
          onOpenChange={setDrawerOpen}
          onReview={(payload) => reviewMutation.mutateAsync(payload)}
          onConfirm={async (runId) => {
            await confirmMutation.mutateAsync(runId);
            setDrawerOpen(false);
          }}
          busy={reviewMutation.isPending || confirmMutation.isPending}
        />
      ) : null}
    </>
  );
  const empty = !data?.datasets.length;
  const pageActions = {
    hasDatasets: !empty && Boolean(data?.owned_targets.length),
    onReview: actions.review,
  };
  return {
    actions: pageActions,
    overlays,
    ...researchView({
      readiness,
      tab,
      empty,
      datasets,
      backlinkFigures,
      collection,
      actions,
      cancelling: cancelMutation.isPending,
      savedView: (researchTab) =>
        savedViewFilters({
          scopes,
          scope: activeScope,
          markets,
          market: activeMarket,
          tab: researchTab,
          onScope: setScope,
          onMarket: setMarket,
        }),
      onOpen: (dataset) => {
        openComparison(dataset);
        setTab('keywords');
      },
    }),
  };
}

function researchView({
  readiness,
  tab,
  empty,
  datasets,
  backlinkFigures,
  collection,
  actions,
  cancelling,
  savedView,
  onOpen,
}: Readonly<{
  readiness: UseQueryResult<SearchIntelligenceReadiness>;
  tab: PageTab;
  empty: boolean;
  datasets: SearchIntelligenceDataset[];
  backlinkFigures: SearchIntelligenceReadiness['backlink_figures'];
  collection: SearchCollection | null;
  actions: ReturnType<typeof useRoleActions>;
  cancelling: boolean;
  savedView: (tab: Tab) => FilterDefinition[];
  onOpen: (dataset: SearchIntelligenceDataset) => void;
}>): Readonly<{ filters?: FilterBarProps; body: ReactNode }> {
  if (readiness.isPending)
    return {
      filters: tab === 'overview' ? undefined : RESERVED_CONTROLS,
      body: statePanels((value) => <ResearchLoading tab={value} />),
    };
  if (isUnread(readiness))
    return {
      body: statePanels(() => (
        <StateBlock
          kind="error"
          {...readErrorProps(readiness)}
          fallback="Keyword research could not be loaded."
          title="Keyword research could not be loaded"
        />
      )),
    };
  const loaded = readiness.data;
  const stale = <StaleNotice read={readiness} subject="keyword research" />;
  if (!loaded.connected && !loaded.datasets.length)
    return {
      body: statePanels(() => (
        <>
          {stale}
          <NotConnected />
        </>
      )),
    };
  if (!loaded.owned_targets.length)
    return {
      body: statePanels(() => (
        <>
          {stale}
          <StateBlock
            kind="empty"
            icon={Settings2}
            heading="Add your website address"
            action={
              <Button asChild>
                <ProjectLink href="/projects">Edit the project</ProjectLink>
              </Button>
            }
          />
        </>
      )),
    };
  const firstRun = actions.analysis ? (
    <Button onClick={actions.analysis}>Review first analysis</Button>
  ) : undefined;
  return {
    filters:
      tab === 'demand'
        ? undefined
        : pageControls({
            datasets,
            collection: empty ? null : collection,
            onSeed: actions.onSeed,
            onMatch: actions.onMatch,
            onExpand: actions.onExpand,
            savedView: savedView(tab),
          }),
    body: (
      <SectionStack>
        {stale}
        <UnavailableNotice data={loaded} />
        <RunNotice
          run={loaded.latest_run}
          onCancel={actions.cancel}
          onReview={actions.analysis}
          cancelling={cancelling}
        />
        {empty ? (
          statePanels((value) => <NoAnalysisYet tab={value} action={firstRun} />)
        ) : (
          <ResearchPanels
            data={loaded}
            datasets={datasets}
            backlinkFigures={backlinkFigures}
            collection={collection}
            onOpen={onOpen}
          />
        )}
      </SectionStack>
    ),
  };
}

/**
 * The page's actions, each only for a role that may take it: reviews and
 * cancels start or stop DataForSEO spend (run); saving citation matches is a write.
 */
function useRoleActions({
  openReview,
  cancel,
  openMatch,
}: Readonly<{
  openReview: (action: SearchReviewAction) => void;
  cancel: (runId: string) => void;
  openMatch: (targetOrigin: string | undefined) => void;
}>): Readonly<
  CollectionActions & {
    review?: (action: SearchReviewAction) => void;
    analysis?: () => void;
    cancel?: (runId: string) => void;
  }
> {
  const canRun = useWorkspaceCapability('run');
  const canWrite = useWorkspaceCapability('write');
  const onMatch = canWrite ? openMatch : undefined;
  if (!canRun) return { onMatch };
  return {
    review: openReview,
    analysis: () => openReview('analysis'),
    cancel,
    onSeed: () => openReview('seed'),
    onExpand: () => openReview('increase_depth'),
    onMatch,
  };
}

function ResearchLoading({ tab }: Readonly<{ tab: Tab }>) {
  if (tab === 'overview')
    return <ShapeSkeleton label="Loading keywords…" shape={{ kind: 'figures', count: 5 }} />;
  return (
    <Section>
      <ShapeSkeleton label="Loading keywords…" shape={{ kind: 'table', columns: 6 }} />
    </Section>
  );
}

function ResearchPanels({
  data,
  datasets,
  backlinkFigures,
  collection,
  onOpen,
}: Readonly<{
  data: SearchIntelligenceReadiness;
  datasets: SearchIntelligenceDataset[];
  backlinkFigures: SearchIntelligenceReadiness['backlink_figures'];
  collection: SearchCollection | null;
  onOpen: (dataset: SearchIntelligenceDataset) => void;
}>) {
  return (
    <>
      <TabPanel value="overview" box="shrink">
        <SearchIntelligenceOverview
          datasets={datasets}
          backlinkFigures={backlinkFigures}
          competitors={data.competitors}
          ownedHostname={data.owned_targets[0]?.hostname ?? ''}
          onOpen={onOpen}
        />
      </TabPanel>
      {RESEARCH_TABS.filter((value) => value !== 'overview').map((value) => (
        <TabPanel key={value} value={value} box="shrink">
          {collection?.tab === value ? (
            <SearchIntelligenceCollection
              collection={collection}
              datasets={datasets}
              backlinkFigures={backlinkFigures}
            />
          ) : null}
        </TabPanel>
      ))}
    </>
  );
}

function PageActions({
  hasDatasets,
  onReview,
}: Readonly<{
  hasDatasets: boolean;
  /** Opens a review of paid provider work; omitted for a role that may not run one. */
  onReview?: (action: SearchReviewAction) => void;
}>) {
  return (
    <>
      {onReview && hasDatasets ? (
        <>
          <Button variant="secondary" onClick={() => onReview('refresh')}>
            <Icon icon={RefreshCw} />
            Refresh
          </Button>
          <MastheadPrimary>
            <Button variant="primary" onClick={() => onReview('analysis')}>
              <Icon icon={Plus} />
              New analysis
            </Button>
          </MastheadPrimary>
        </>
      ) : null}
    </>
  );
}

function pageControls({
  datasets,
  collection,
  savedView,
  ...actions
}: Readonly<
  {
    datasets: SearchIntelligenceDataset[];
    collection: SearchCollection | null;
    savedView: FilterDefinition[];
  } & CollectionActions
>) {
  if (!collection && !savedView.length) return undefined;
  return scopeControls({
    savedView,
    collection: collection ?? undefined,
    action: collection ? (
      <CollectionAction collection={collection} datasets={datasets} {...actions} />
    ) : undefined,
  });
}

type CollectionActions = {
  onSeed?: () => void;
  onMatch?: (targetOrigin: string | undefined) => void;
  onExpand?: () => void;
};

function CollectionAction({
  collection,
  datasets,
  onSeed,
  onMatch,
  onExpand,
}: Readonly<
  {
    collection: SearchCollection;
    datasets: SearchIntelligenceDataset[];
  } & CollectionActions
>) {
  const matchable =
    collection.tab === 'backlinks' &&
    referringLists(datasets).some((dataset) => dataset.target_origin === collection.target);
  const expandable = Boolean(collection.dataset);
  return (
    <>
      {collection.tab === 'keywords' && onSeed ? (
        <Button variant="secondary" onClick={onSeed}>
          Research a keyword
        </Button>
      ) : null}
      {matchable && onMatch ? (
        <Button variant="secondary" onClick={() => onMatch(collection.target)}>
          Match with Visibility citations
        </Button>
      ) : null}
      {expandable && onExpand ? (
        <Button variant="quiet" onClick={onExpand}>
          Review depth
        </Button>
      ) : null}
    </>
  );
}
