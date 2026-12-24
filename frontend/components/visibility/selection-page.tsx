import { useQuery } from '@tanstack/react-query';

import type { FilterDefinition } from '@/components/ui/all-filters';
import type { FilterBarProps } from '@/components/ui/filter-bar';
import { readErrorProps } from '@/components/ui/notice';
import { SectionStack } from '@/components/ui/section';
import { StateBlock } from '@/components/ui/state-block';
import { VisibilityEmptyState, type EmptyPage } from '@/components/visibility/empty-state';
import {
  placesPersona,
  placesTopic,
  useVisibilityFilterMenu,
} from '@/components/visibility/visibility-toolbar';
import { topicsQueries } from '@/lib/api/topics';
import { visibilityQueries } from '@/lib/api/visibility-queries';
import type { VisibilityView } from '@/lib/visibility/dashboard';
import type {
  useVisibilityFilters,
  useVisibilityQueries,
} from '@/lib/visibility/use-visibility-dashboard';

type Filters = ReturnType<typeof useVisibilityFilters>;
type Queries = ReturnType<typeof useVisibilityQueries>;

export type SelectionPageState = 'loading' | 'error' | 'empty' | null;

export function selectionPageFilterBar(
  state: SelectionPageState,
  filters: readonly FilterDefinition[],
): FilterBarProps | undefined {
  return state === 'error' ? undefined : { filters };
}

export function selectionPageState(queries: Queries): SelectionPageState {
  if (queries.auditsQuery.isLoading) return 'loading';
  if (queries.hasRuns) return null;
  return queries.auditsQuery.isError ? 'error' : 'empty';
}

export function SelectionPageStateBlock({
  state,
  queries,
  page,
}: Readonly<{ state: Exclude<SelectionPageState, null>; queries: Queries; page: EmptyPage }>) {
  if (state === 'empty')
    return <VisibilityEmptyState activeRun={queries.activeRun ?? null} page={page} />;
  if (state === 'loading')
    return (
      <SectionStack aria-busy>
        <StateBlock kind="loading" label="Loading visibility…" shape={{ kind: 'figures' }} />
        <StateBlock kind="loading" label="Loading the trend…" shape={{ kind: 'chart' }} />
        <StateBlock kind="loading" label="Loading the evidence…" shape={{ kind: 'table' }} />
      </SectionStack>
    );
  return (
    <StateBlock
      kind="error"
      {...readErrorProps(queries.auditsQuery)}
      title="Couldn't load this project's runs"
      fallback="The request failed or timed out."
    />
  );
}

export function useSelectionPageFilters({
  view,
  filters,
  queries,
}: Readonly<{
  view: VisibilityView;
  filters: Filters;
  queries: Queries;
}>): readonly FilterDefinition[] {
  const { visibilityQuery } = queries;
  const topical = placesTopic(view);
  const topicsQuery = useQuery({
    ...topicsQueries.list({ workspaceId: queries.workspaceId, projectId: queries.projectId }),
    enabled: topical,
  });
  const persona = placesPersona(view);
  const personasQuery = useQuery({
    ...visibilityQueries.personas({
      workspaceId: queries.workspaceId,
      projectId: queries.projectId,
    }),
    enabled: persona,
  });
  return useVisibilityFilterMenu({
    view,
    runs: queries.runPicker,
    selectedRunId: filters.selectedRunId,
    onSelectMeasurement: filters.selectMeasurement,
    engine: filters.engine,
    onChangeEngine: filters.setEngine,
    measuredEngines: visibilityQuery.isLoading
      ? 'loading'
      : (visibilityQuery.data?.per_engine?.map((row) => row.logical_engine) ?? null),
    promptOptions: queries.promptOptions,
    promptId: filters.promptId,
    onChangePrompt: filters.setPromptId,
    range: filters.range,
    onSelectPeriod: filters.selectPeriod,
    granularity: filters.granularity,
    onChangeGranularity: filters.setGranularity,
    cohort: filters.cohort,
    onChangeCohort: filters.setCohort,
    selectionMode: queries.selectionMode,
    outcome: filters.outcome,
    onChangeOutcome: filters.setOutcome,
    markets: queries.markets,
    market: filters.market,
    onChangeMarket: filters.setMarket,
    ...(topical
      ? { topics: topicsQuery.data ?? [], topic: filters.topic, onChangeTopic: filters.setTopic }
      : {}),
    ...(persona
      ? {
          personas: personasQuery.data?.personas ?? [],
          persona: filters.persona,
          onChangePersona: filters.setPersona,
        }
      : {}),
  });
}
