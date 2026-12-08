import { z } from 'zod';
import { crawlRobotsHandlingSchema, crawlScheduleCadenceSchema } from './site-health/crawl.ts';
import { META_SUGGESTION_BATCH_MAX } from './site-health/meta-suggestions.ts';

export const siteCrawlCreateRequestSchema = z.strictObject({
  project_id: z.uuid(),
  robots: crawlRobotsHandlingSchema.nullable().optional(),
});
export type SiteCrawlCreateRequest = z.input<typeof siteCrawlCreateRequestSchema>;

export const crawlScheduleUpdateRequestSchema = z.strictObject({
  enabled: z.boolean(),
  cadence: crawlScheduleCadenceSchema,
});
export type CrawlScheduleUpdateRequest = z.input<typeof crawlScheduleUpdateRequestSchema>;

export const metaSuggestionGenerateRequestSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('pages'),
    site_url_ids: z.array(z.uuid()).min(1).max(META_SUGGESTION_BATCH_MAX),
  }),
  z.strictObject({ kind: z.literal('all') }),
]);
export type MetaSuggestionGenerateRequest = z.input<typeof metaSuggestionGenerateRequestSchema>;
