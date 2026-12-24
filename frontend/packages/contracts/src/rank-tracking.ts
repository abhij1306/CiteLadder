import { z } from 'zod';

const uuid = () => z.uuid();
const count = z.int().nonnegative();
const position = z.int().positive();
const timestamp = z.string();

export const RANK_KEYWORD_MAX_CHARS = 700;
export const RANK_KEYWORDS_PER_REQUEST = 1000;
const RANK_IMPORT_MAX_CHARS = 200_000;

export const rankDeviceSchema = z.enum(['desktop', 'mobile']);
export type RankDevice = z.infer<typeof rankDeviceSchema>;
export const rankCadenceSchema = z.enum(['daily', 'weekly', 'monthly']);
export type RankCadence = z.infer<typeof rankCadenceSchema>;

const keywordText = z.string().trim().min(1).max(RANK_KEYWORD_MAX_CHARS);
const target = {
  market_id: uuid().nullable().default(null),
  device: rankDeviceSchema.default('desktop'),
};

export const rankKeywordsAddRequestSchema = z.object({
  keywords: z.array(keywordText).min(1).max(RANK_KEYWORDS_PER_REQUEST),
  ...target,
});
export type RankKeywordsAddRequest = z.output<typeof rankKeywordsAddRequestSchema>;

export const rankKeywordsImportRequestSchema = z.object({
  csv: z.string().min(1).max(RANK_IMPORT_MAX_CHARS),
  ...target,
});
export type RankKeywordsImportRequest = z.output<typeof rankKeywordsImportRequestSchema>;

export const rankKeywordsAddedSchema = z.object({
  added: count,
  existing: count,
  rejected: z.array(z.object({ keyword: z.string(), reason: z.enum(['too_long', 'limit']) })),
});
export type RankKeywordsAdded = z.infer<typeof rankKeywordsAddedSchema>;

export const rankScheduleRequestSchema = z.object({ cadence: rankCadenceSchema.nullable() });
export type RankScheduleRequest = z.infer<typeof rankScheduleRequestSchema>;

const rankAioSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('absent') }),
  z.object({ kind: z.literal('cited'), url: z.string() }),
  z.object({ kind: z.literal('not_cited') }),
  z
    .object({ kind: z.literal('unresolved') })
    .describe('Google hid the sites behind some cited links, and none of the others is yours.'),
]);
export type RankAio = z.infer<typeof rankAioSchema>;

export const rankCompetitorPositionSchema = z.object({
  competitor_id: uuid(),
  name: z.string(),
  position: position.nullable(),
  url: z.string().nullable(),
});

const failedCheck = z.object({
  kind: z.literal('failed'),
  checked_at: timestamp,
  error_code: z.string(),
});
const observedCheck = z.object({
  kind: z.literal('observed'),
  checked_at: timestamp,
  position: position.nullable(),
  url: z.string().nullable(),
  aio: rankAioSchema,
  competitors: z.array(rankCompetitorPositionSchema),
});
const rankRunCheckSchema = z.discriminatedUnion('kind', [failedCheck, observedCheck]);
export type RankRunCheck = z.infer<typeof rankRunCheckSchema>;
const rankCheckSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('not_run') }),
  failedCheck,
  observedCheck,
]);
export type RankCheck = z.infer<typeof rankCheckSchema>;

const rankMarketSchema = z.object({
  id: uuid().nullable(),
  label: z.string(),
  country_code: z.string(),
  language_code: z.string(),
});

const rankKeywordSchema = z.object({
  id: uuid(),
  keyword: z.string(),
  market: rankMarketSchema,
  device: rankDeviceSchema,
  created_at: timestamp,
  latest: rankCheckSchema,
  previous: rankCheckSchema,
});
export type RankKeyword = z.infer<typeof rankKeywordSchema>;

const rankTrendPointSchema = z.object({
  date: z.string(),
  checked: count,
  ranked: count,
  average_position: z.number().positive().nullable(),
});
export type RankTrendPoint = z.infer<typeof rankTrendPointSchema>;

const rankSummarySchema = z.object({
  tracked: count,
  not_run: count,
  failed: count,
  observed: count,
  ranked: count,
  in_top: count,
  aio_shown: count,
  aio_cited: count,
  aio_unresolved: count
    .optional()
    .describe(
      'Of `aio_shown`, the ones whose cited sites Google hid: neither cited nor not cited.',
    ),
  average_position: z.number().positive().nullable(),
});
export type RankSummary = z.infer<typeof rankSummarySchema>;

const rankScheduleSchema = z.object({
  cadence: rankCadenceSchema,
  enabled: z.boolean(),
  next_run_at: timestamp.nullable(),
});

export const rankTrackingSchema = z.object({
  keywords: z.array(rankKeywordSchema),
  summary: rankSummarySchema,
  trend: z.array(rankTrendPointSchema),
  top_position: position,
  max_keywords: position,
  schedule: rankScheduleSchema.nullable(),
  running: z.boolean(),
  markets: z.array(rankMarketSchema),
});
export type RankTracking = z.infer<typeof rankTrackingSchema>;

export const rankHistorySchema = z.object({
  keyword: rankKeywordSchema.omit({ latest: true, previous: true }),
  checks: z.array(rankRunCheckSchema),
  trend: z.array(rankTrendPointSchema),
});
export type RankHistory = z.infer<typeof rankHistorySchema>;

export const rankRunSchema = z.object({ audit_ids: z.array(uuid()), checks: count });
export type RankRun = z.infer<typeof rankRunSchema>;
