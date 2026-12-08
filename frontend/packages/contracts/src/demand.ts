import { z } from 'zod';

const responseObject = <Shape extends z.ZodRawShape>(shape: Shape) => z.object(shape);

export const demandSignalSchema = responseObject({
  id: z.uuid(),
  snapshot_id: z.uuid(),
  signal_type: z.string(),
  state: z.string(),
  topic_cluster: z.string(),
  page_url: z.string(),
  evidence: z.record(z.string(), z.unknown()),
  metrics: z.record(z.string(), z.unknown()),
  coverage: z.record(z.string(), z.unknown()),
  limitations: z.array(z.string()),
  source_metric_row_count: z.number().int().nullable(),
  source_artifact_count: z.number().int().nullable(),
  priority_score: z.number().nullable(),
  priority_inputs: z.record(z.string(), z.unknown()),
  created_at: z.string(),
  action_id: z.uuid().nullable(),
});

export const demandDetectorSchema = z.enum([
  'striking_distance',
  'cannibalization',
  'property_relative_ctr_gap',
  'high_impression_low_ctr',
  'query_trends',
]);
export type DemandDetector = z.infer<typeof demandDetectorSchema>;

export const demandDetectorStateSchema = z.enum([
  'available',
  'partial',
  'unavailable',
  'insufficient_history',
]);
export type DemandDetectorState = z.infer<typeof demandDetectorStateSchema>;

export const demandSnapshotSummarySchema = responseObject({
  signal_count: z.number().int(),
  counts_by_type: z.record(z.string(), z.number().int()),
  detectors: z.record(
    demandDetectorSchema,
    responseObject({
      state: demandDetectorStateSchema,
      counts_by_classification: z.record(z.string(), z.number().int()),
      limitations: z.array(z.string()),
    }),
  ),
});
export type DemandSnapshotSummary = z.infer<typeof demandSnapshotSummarySchema>;

export const demandDetectorPolicySchema = responseObject({
  striking_distance: responseObject({
    min_impressions: z.number(),
    min_position: z.number(),
    max_position: z.number(),
  }),
  cannibalization: responseObject({
    min_page_impressions: z.number(),
    min_page_share: z.number(),
  }),
  ctr_gap: responseObject({
    min_candidate_impressions: z.number(),
    relative_threshold: z.number(),
    absolute_threshold: z.number(),
    min_cohort_rows: z.number(),
    min_cohort_impressions: z.number(),
  }),
  low_ctr: responseObject({
    min_impressions: z.number(),
    ctr_threshold: z.number(),
    max_signals: z.number(),
  }),
  trends: responseObject({
    window_days: z.number(),
    required_days: z.number(),
    emerging_ratio: z.number(),
    declining_ratio: z.number(),
  }),
});
export type DemandDetectorPolicy = z.infer<typeof demandDetectorPolicySchema>;

export const demandSnapshotSchema = responseObject({
  id: z.uuid(),
  project_id: z.uuid(),
  window_start: z.string(),
  window_end: z.string(),
  source_hash: z.string(),
  prior_snapshot_id: z.uuid().nullable(),
  source_artifact_count: z.number().int(),
  source_metric_row_count: z.number().int(),
  coverage: z.record(z.string(), z.unknown()),
  summary: demandSnapshotSummarySchema,
  comparison: z.record(z.string(), z.unknown()).nullable(),
  formula_version: z.string(),
  analyzer_version: z.string(),
  created_at: z.string(),
  signals: z.array(demandSignalSchema),
  detector_policy: demandDetectorPolicySchema,
});

export const demandRecomputeResponseSchema = responseObject({
  task_id: z.uuid().nullable(),
  status: z.string(),
});

export const demandRecomputeRequestSchema = z.strictObject({
  window_start: z.iso.date(),
  window_end: z.iso.date(),
});
export type DemandRecomputeRequest = z.input<typeof demandRecomputeRequestSchema>;

export const demandClassificationOverrideRequestSchema = z.strictObject({
  query: z.string().min(1).max(512),
  classification: z.enum(['branded', 'non_branded', 'ambiguous']),
});
export type DemandClassificationOverrideRequest = z.input<
  typeof demandClassificationOverrideRequestSchema
>;
