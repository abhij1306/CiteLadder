import { MARKET_COUNTRIES } from '@citeladder/contracts/markets';
import { SEARCH_DATASET_KINDS } from '@citeladder/contracts/search-intelligence';
import { z } from 'zod';
import { WorkspaceScope } from '../db/workspace-scope.ts';
import {
  preferencesBody,
  type Preferences,
  reviewBody,
} from '../routes/search-intelligence-contracts.ts';
import {
  datasetDepth,
  pickOwnedTarget,
  reviewTerms,
  savedProject,
} from '../search-intelligence/reviews.ts';
import { surfaceMarkets } from '../search-surfaces/locations.ts';
import {
  changedRows,
  given,
  minuteOf,
  plural,
  words,
  type PreviewContext,
  type PreviewRow,
} from './kind.ts';

const countryName = (code: string) =>
  MARKET_COUNTRIES.find(({ value }) => value === code)?.label ?? code;

type Review = z.output<typeof reviewBody>;
type Saved = Awaited<ReturnType<typeof savedProject>>;

export const researchProject = ({ db, workspaceId, projectId }: PreviewContext) =>
  savedProject(db, { workspace: new WorkspaceScope(workspaceId), projectId });

const competitorName = (saved: Saved, id: string) =>
  saved.competitors.find((row) => row.id === id)?.name ?? 'Unknown competitor';

function siteOf(saved: Saved, id: string | null) {
  if (!id) return 'The project’s website';
  return saved.targets.find((target) => target.identity === id)?.origin ?? 'Unknown site';
}

function locationName(code: number | null) {
  if (!code) return 'Project location';
  const market = surfaceMarkets('google_ai_overview').find((row) => row.location_code === code);
  return market ? countryName(market.country_code) : `Location ${code}`;
}

function datasetText(saved: Saved, item: Review['datasets'][number]) {
  const traits = SEARCH_DATASET_KINDS[item.kind];
  const about = traits.comparison ? 'compared with' : 'of';
  return [
    words(item.kind),
    ...(item.seed ? [`for “${item.seed}”`] : []),
    ...(item.competitor_id ? [`${about} ${competitorName(saved, item.competitor_id)}`] : []),
    `up to ${plural(datasetDepth(item), 'row')}`,
    ...(traits.keyword ? [`by ${item.order}`] : []),
    ...(item.min_volume === null ? [] : [`at least ${item.min_volume} searches`]),
    ...(item.grouping === 'as_is' ? [] : [words(item.grouping)]),
  ].join(', ');
}

export function preferenceRows(saved: Saved, preferences: Preferences): PreviewRow[] {
  const names = preferences.competitor_ids.map((id) => competitorName(saved, id));
  return [
    { label: 'Research scope', value: words(preferences.research_scope) },
    { label: 'Site', value: siteOf(saved, preferences.owned_target_id) },
    { label: 'Competitors', value: names.join(', ') || 'None' },
    {
      label: 'Market',
      value: `${locationName(preferences.location_code)} · ${preferences.language_code || 'project language'}`,
    },
    { label: 'Reuse recent data', value: preferences.reuse_recent ? 'Yes' : 'No' },
    {
      label: 'List depths',
      value: Object.entries(preferences.depths)
        .map(([kind, depth]) => `${words(kind)} ${depth}`)
        .join(', '),
    },
  ];
}

export const savedPreferences = (saved: Saved) =>
  preferencesBody.parse(saved.project.search_intelligence_preferences);

const frozenReview = z.object({
  research_scope: preferencesBody.shape.research_scope.optional(),
  datasets: reviewBody.shape.datasets,
  owned_target: z.object({ origin: z.string() }),
  location_code: z.number().nullable(),
  language_code: z.string(),
});

export async function frozenRows(context: PreviewContext, frozen: unknown): Promise<PreviewRow[]> {
  const saved = await researchProject(context);
  const review = frozenReview.parse(frozen);
  return [
    ...review.datasets.map((item) => ({ label: 'Dataset', value: datasetText(saved, item) })),
    { label: 'Site', value: review.owned_target.origin },
    ...given('Research scope', review.research_scope && words(review.research_scope)),
    { label: 'Market', value: `${locationName(review.location_code)} · ${review.language_code}` },
  ];
}

export async function reviewRows(context: PreviewContext, payload: Review): Promise<PreviewRow[]> {
  const saved = await researchProject(context);
  const terms = reviewTerms(saved.project, payload);
  const connection = payload.connection_id
    ? await context.db
        .selectFrom('provider_connections')
        .select('label')
        .where('workspace_id', '=', context.workspaceId)
        .where('id', '=', payload.connection_id)
        .executeTakeFirst()
    : undefined;
  const previous = payload.previous_run_id
    ? await context.db
        .selectFrom('search_intelligence_runs')
        .select('created_at')
        .where('workspace_id', '=', context.workspaceId)
        .where('project_id', '=', context.projectId)
        .where('id', '=', payload.previous_run_id)
        .executeTakeFirst()
    : undefined;
  const defaults = payload.save_as_defaults
    ? changedRows({
        now: preferenceRows(saved, savedPreferences(saved)),
        after: preferenceRows(saved, terms),
      }).map((row) => ({ ...row, label: `Default ${row.label.toLowerCase()}` }))
    : [];
  return [
    { label: 'Action', value: words(payload.action) },
    ...given('Follows the run of', previous && minuteOf(previous.created_at)),
    ...payload.datasets.map((item) => ({ label: 'Dataset', value: datasetText(saved, item) })),
    { label: 'Site', value: pickOwnedTarget(saved, payload.owned_target_id).origin },
    { label: 'Research scope', value: words(terms.research_scope) },
    {
      label: 'Market',
      value: `${locationName(terms.location_code)} · ${terms.language_code}`,
    },
    { label: 'Reuse recent data', value: terms.reuse_recent ? 'Yes' : 'No' },
    ...given('Connection', connection?.label),
    {
      label: 'Saved as defaults',
      value: payload.save_as_defaults ? 'Yes: these become the project’s research defaults' : 'No',
    },
    ...defaults,
    { label: 'Spend', value: 'Nothing until the quoted run is confirmed' },
  ];
}
