import type { ReactNode } from 'react';

import type { AccuracyResponse } from '@citeladder/contracts/fact-checking';

import { PerceptionView } from '@/components/perception/perception-brand';
import { PerceptionFactChecking } from '@/components/perception/perception-factcheck';
import { ReportPage } from '@/components/templates/report-page';
import type { FigureSegment } from '@/components/ui/figure-strip';
import { readErrorProps } from '@/components/ui/notice';
import { StateBlock } from '@/components/ui/state-block';
import { PERCEPTION_TABS, PUBLIC_PERCEPTION_TABS, type PerceptionTab } from '@/lib/perception/tabs';
import { TabPanel, TabRow, TabsRoot } from '@/components/ui/tabs';
import { ActiveRunBanner } from '@/components/visibility/active-run-banner';
import { VisibilityEmptyState } from '@/components/visibility/empty-state';
import { AnalysisRead, SelectionGate } from '@/components/visibility/selection-gate';
import {
  selectionPageFilterBar,
  selectionPageState,
  useSelectionPageFilters,
} from '@/components/visibility/selection-page';
import { availabilityLabel } from '@/lib/format';
import { stringUrlCodec, useUrlState } from '@/lib/navigation/url-state';
import { useBrandFacts } from '@/lib/project/use-brand-facts';
import { useAccuracy, useFactViews } from '@/lib/visibility/use-accuracy';
import { FACT_CHECK_COHORT } from '@/lib/visibility/prompt-cohort';
import { usePerception } from '@/lib/visibility/use-perception';
import {
  useVisibilityFilters,
  useVisibilityQueries,
} from '@/lib/visibility/use-visibility-dashboard';

const TAB_CODEC = stringUrlCodec<PerceptionTab>(
  PERCEPTION_TABS.map((item) => item.value),
  'brand',
);

type Queries = ReturnType<typeof useVisibilityQueries>;

export function PerceptionScreen() {
  const { pilot, holding, tab, setTab, items } = usePerceptionTab();
  const filters = useVisibilityFilters({
    defaultSelection: 'range',
    defaultCohort: tab === 'fact-checking' ? FACT_CHECK_COHORT : undefined,
  });
  const reads = !holding;
  const queries = useVisibilityQueries(filters, 'perception', { active: reads });
  const perception = usePerception({ filters, queries, open: reads && tab === 'brand' });
  const accuracy = useAccuracy({ filters, queries, open: reads && pilot });
  const factViews = useFactViews({ filters, queries, accuracy, open: tab === 'fact-checking' });
  const pageFilters = useSelectionPageFilters({ view: 'perception', filters, queries });
  const state = selectionPageState(queries);
  const ready = state === null;
  const brandFact = pilot ? settledFactFigure(accuracy, () => setTab('fact-checking')) : undefined;
  const view =
    tab === 'fact-checking' ? (
      <PerceptionFactChecking query={accuracy} views={factViews} />
    ) : (
      <BrandTab query={perception} factFigure={brandFact} />
    );
  return (
    <TabsRoot value={tab} onValueChange={setTab}>
      <ReportPage
        tabs={<TabRow items={items} ariaLabel="Perception views" />}
        filters={selectionPageFilterBar(state, pageFilters)}
      >
        <RunBanner queries={queries} />
        <TabPanel value={tab}>
          <SelectionTab ready={ready} queries={queries} view={view} />
        </TabPanel>
      </ReportPage>
    </TabsRoot>
  );
}

function settledFactFigure(
  accuracy: ReturnType<typeof useAccuracy>,
  onOpen: Parameters<typeof factFigure>[1],
) {
  return factFigure(accuracy.isPlaceholderData ? undefined : accuracy.data, onOpen);
}

function usePerceptionTab() {
  const brandFacts = useBrandFacts();
  const pilot = brandFacts.data?.enabled ?? false;
  const [requested, setTab] = useUrlState('tab', TAB_CODEC);
  const tab = pilot || requested !== 'fact-checking' ? requested : 'brand';
  return {
    pilot,
    holding: requested === 'fact-checking' && brandFacts.isPending,
    tab,
    setTab,
    items: pilot ? PERCEPTION_TABS : PUBLIC_PERCEPTION_TABS,
  };
}

function SelectionTab({
  ready,
  queries,
  view,
}: Readonly<{ ready: boolean; queries: Queries; view: ReactNode }>) {
  if (!ready) return <PageState queries={queries} />;
  return <SelectionGate query={queries.visibilityQuery}>{() => view}</SelectionGate>;
}

function RunBanner({ queries }: Readonly<{ queries: Queries }>) {
  return queries.activeRun && queries.hasRuns ? <ActiveRunBanner run={queries.activeRun} /> : null;
}

function BrandTab({
  query,
  factFigure: figure,
}: Readonly<{ query: ReturnType<typeof usePerception>; factFigure?: FigureSegment }>) {
  return (
    <AnalysisRead
      query={query}
      title="Couldn't load perception"
      busyLabel="Updating perception"
      busy={query.isFetching}
      ready={query.data}
    >
      {(data) => <PerceptionView data={data} factFigure={figure} />}
    </AnalysisRead>
  );
}

const ACCURACY_MISSING: Record<Exclude<AccuracyResponse['state'], 'value'>, string> = {
  not_enabled: 'Not enabled',
  no_facts: 'No confirmed facts',
  no_claims: 'No claims',
  pending: 'Checking',
  unavailable: availabilityLabel('unavailable'),
};

function factFigure(data: AccuracyResponse | undefined, onSelect: () => void): FigureSegment {
  return {
    key: 'contradicted',
    label: 'Contradicted claims',
    value: data?.state === 'value' ? String(data.score.coverage.contradicted) : null,
    missingState: data?.state === 'unavailable' ? 'unavailable' : undefined,
    missingLabel: data && data.state !== 'value' ? ACCURACY_MISSING[data.state] : undefined,
    loading: data === undefined,
    action: { label: 'Open fact-checking', onSelect },
  };
}

function PageState({ queries }: Readonly<{ queries: Queries }>) {
  const { auditsQuery } = queries;
  if (auditsQuery.isLoading)
    return <StateBlock kind="loading" label="Loading perception…" shape={{ kind: 'figures' }} />;
  if (auditsQuery.isError)
    return (
      <StateBlock
        kind="error"
        {...readErrorProps(auditsQuery)}
        title="Couldn't load this project's runs"
        fallback="The request failed or timed out."
      />
    );
  return <VisibilityEmptyState activeRun={queries.activeRun ?? null} page="perception" />;
}
