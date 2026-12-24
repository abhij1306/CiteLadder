import { z } from 'zod';

const responseObject = <Shape extends z.ZodRawShape>(shape: Shape) => z.object(shape);

export const searchTargetSchema = responseObject({
  identity: z.string(),
  label: z.string(),
  registrable_domain: z.string(),
  hostname: z.string(),
  origin: z.string(),
  source_kind: z.string(),
});
export const researchScopeSchema = z.enum(['exact_host', 'domain_subdomains']);

export const searchDatasetKindSchema = z.enum([
  'footprint',
  'ranking_keywords',
  'keyword_suggestions',
  'missing_keywords',
  'shared_keywords',
  'backlink_summary',
  'referring_domains',
  'destination_pages',
  'organic_pages',
  'backlinks',
  'backlink_history',
]);
export type SearchDatasetKind = z.infer<typeof searchDatasetKindSchema>;

type SearchDatasetTraits = Readonly<{
  owned: boolean;
  competitor: boolean;
  comparison: boolean;
  keyword: boolean;
  backlink: boolean;
  fixedDepth: boolean;
  summary: boolean;
  seed: boolean;
}>;

const traits = (set: Partial<SearchDatasetTraits>): SearchDatasetTraits => ({
  owned: false,
  competitor: false,
  comparison: false,
  keyword: false,
  backlink: false,
  fixedDepth: false,
  summary: false,
  seed: false,
  ...set,
});
const ownedAndCompetitor = { owned: true, competitor: true } as const;

export const SEARCH_DATASET_KINDS: Readonly<Record<SearchDatasetKind, SearchDatasetTraits>> = {
  footprint: traits({ ...ownedAndCompetitor, fixedDepth: true, summary: true }),
  ranking_keywords: traits({ ...ownedAndCompetitor, keyword: true }),
  keyword_suggestions: traits({ owned: true, keyword: true, seed: true }),
  missing_keywords: traits({ competitor: true, comparison: true, keyword: true }),
  shared_keywords: traits({ competitor: true, comparison: true, keyword: true }),
  backlink_summary: traits({
    ...ownedAndCompetitor,
    backlink: true,
    fixedDepth: true,
    summary: true,
  }),
  referring_domains: traits({ ...ownedAndCompetitor, backlink: true }),
  destination_pages: traits({ ...ownedAndCompetitor, backlink: true }),
  organic_pages: traits(ownedAndCompetitor),
  backlinks: traits({ ...ownedAndCompetitor, backlink: true }),
  backlink_history: traits({ ...ownedAndCompetitor, backlink: true, fixedDepth: true }),
};

export const searchDatasetKindsWith = (trait: keyof SearchDatasetTraits): SearchDatasetKind[] =>
  searchDatasetKindSchema.options.filter((kind) => SEARCH_DATASET_KINDS[kind][trait]);

export const searchDatasetTraits = (kind: string): SearchDatasetTraits | undefined => {
  const parsed = searchDatasetKindSchema.safeParse(kind);
  return parsed.success ? SEARCH_DATASET_KINDS[parsed.data] : undefined;
};
export const searchRunStatusSchema = z.enum([
  'reviewed',
  'queued',
  'running',
  'succeeded',
  'partial',
  'failed',
  'uncertain',
  'cancelled',
]);
export type SearchRunStatus = z.infer<typeof searchRunStatusSchema>;
export const searchPreferencesSchema = responseObject({
  research_scope: researchScopeSchema.optional(),
  owned_target_id: z.string().nullable(),
  competitor_ids: z.array(z.uuid()),
  location_code: z.number().int().nullable(),
  language_code: z.string(),
  reuse_recent: z.boolean(),
  depths: z.record(z.string(), z.number().int()),
});
export const plannedDatasetSchema = responseObject({
  dataset_key: z.string(),
  dataset_kind: z.string(),
  target_origin: z.string(),
  comparison_origin: z.string(),
  requested_rows: z.number().int(),
  requests: z.number().int(),
  estimated_cost_usd: z.string().nullable(),
});
export const searchRunSchema = responseObject({
  id: z.uuid(),
  status: searchRunStatusSchema,
  action: z.string(),
  pricing_version: z.string(),
  estimated_cost_usd: z.string().nullable(),
  provider_reported_cost_usd: z.string().nullable(),
  planned_calls: z.number().int(),
  completed_calls: z.number().int(),
  planned_rows: z.number().int(),
  received_rows: z.number().int(),
  uncertain_calls: z.number().int(),
  error_code: z.string(),
  error_detail: z.string(),
  expires_at: z.string(),
  confirmed_at: z.string().nullable(),
  cancelled_at: z.string().nullable(),
  completed_at: z.string().nullable(),
  frozen_scope: z.record(z.string(), z.unknown()),
  call_plan: z.array(z.record(z.string(), z.unknown())),
  planned_datasets: z.array(plannedDatasetSchema).optional(),
  reused_datasets: z.array(z.record(z.string(), z.unknown())),
  created_at: z.string(),
});
export const searchDatasetSchema = responseObject({
  research_scope: researchScopeSchema,
  id: z.uuid(),
  run_id: z.uuid(),
  dataset_kind: z.string(),
  target_domain: z.string(),
  target_hostname: z.string(),
  target_origin: z.string(),
  acquisition: z.record(z.string(), z.unknown()),
  comparison_origin: z.string(),
  location_code: z.number().int().nullable(),
  language_code: z.string(),
  status: z.string(),
  coverage: z.string(),
  requested_rows: z.number().int(),
  raw_rows_received: z.number().int(),
  unique_rows_saved: z.number().int(),
  provider_total: z.number().int().nullable(),
  truncated: z.boolean(),
  summary: z.record(z.string(), z.unknown()),
  collection_started_at: z.string().nullable(),
  collection_ended_at: z.string().nullable(),
  published_at: z.string().nullable(),
  filtered_saved_count: z.number().int().nullable().optional(),
}).catchall(z.unknown());
const backlinkFigureSchema = responseObject({
  value: z.number(),
  dataset_id: z.uuid(),
  as_of: z.string().nullable(),
}).nullable();
export const searchBacklinkFiguresSchema = responseObject({
  target_origin: z.string(),
  target_hostname: z.string(),
  research_scope: researchScopeSchema,
  backlinks: backlinkFigureSchema,
  referring_domains: backlinkFigureSchema,
  referring_main_domains: backlinkFigureSchema,
  rank: backlinkFigureSchema,
});
export type BacklinkFigureKey = Exclude<
  keyof z.infer<typeof searchBacklinkFiguresSchema>,
  'target_origin' | 'target_hostname' | 'research_scope'
>;
export const searchReadinessSchema = responseObject({
  connected: z.boolean(),
  connection_id: z.uuid().nullable(),
  owned_targets: z.array(searchTargetSchema),
  competitors: z.array(searchTargetSchema),
  preferences: searchPreferencesSchema,
  latest_run: searchRunSchema.nullable(),
  datasets: z.array(searchDatasetSchema),
  backlink_figures: z.array(searchBacklinkFiguresSchema),
  markets: z.array(responseObject({ country_code: z.string(), location_code: z.number().int() })),
  max_depth: z.number().int(),
});
export const searchRowSchema = responseObject({
  id: z.uuid(),
  dataset_id: z.uuid(),
  call_id: z.uuid().nullable(),
  row_kind: z.string(),
  keyword: z.string(),
  domain: z.string(),
  url: z.string(),
  search_volume: z.number().int().nullable(),
  difficulty: z.number().int().nullable(),
  intent: z.string(),
  rank_group: z.number().int().nullable(),
  owned_rank_group: z.number().int().nullable(),
  etv: z.string().nullable(),
  backlinks: z.number().int().nullable(),
  referring_main_domains: z.number().int().nullable(),
  dataforseo_rank: z.number().int().nullable(),
  auxiliary: z.record(z.string(), z.unknown()),
  action_id: z.uuid().nullable().optional(),
}).catchall(z.unknown());
export const searchDatasetPageSchema = responseObject({
  dataset: searchDatasetSchema,
  rows: z.array(searchRowSchema),
  next_cursor: z.string().nullable(),
});
