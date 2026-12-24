import { z } from 'zod';

import {
  checksRunSchema,
  crawlUrlListSchema,
  pageKindSchema,
  siteCrawlSchema,
  siteUrlSourceSchema,
} from './crawl.ts';
import { responseObject, uuid } from './core.ts';
import { cursorPageSchema } from './pagination.ts';

export const analysisSummaryFields = {
  issue_count: z.number().int().nullable(),
  web_fundamentals_score: z.number().nullable(),
  web_fundamentals_coverage: z.number().nullable(),
  web_fundamentals_state: z.enum(['measured', 'limited_evidence', 'not_measured', 'excluded']),
  aeo_readiness_score: z.number().nullable(),
  aeo_measurement_coverage: z.number().nullable(),
  aeo_measurement_state: z.enum(['measured', 'limited_evidence', 'not_measured', 'excluded']),
  aeo_measurement_reason: z.string(),
  web_fundamentals_checks: checksRunSchema.nullable(),
  aeo_readiness_checks: checksRunSchema.nullable(),
  main_content_indexable: z.boolean().nullable(),
  robots_excluded: z.boolean(),
  last_audited: z.string().nullable(),
  page_kind: pageKindSchema.nullable(),
};

export const inventoryRowSchema = responseObject({
  site_url_id: uuid(),
  normalized_url: z.string(),
  display_url: z.string(),
  title: z.string().nullable(),
  content_type: z.string().nullable(),
  source: siteUrlSourceSchema.nullable(),
  monitored: z.boolean(),
  first_seen_at: z.string().nullable(),
  last_seen_at: z.string().nullable(),
  ...analysisSummaryFields,
});

export const inventoryPageSchema = cursorPageSchema(inventoryRowSchema).extend({
  url_list: crawlUrlListSchema.optional(),
});
export const crawlRunSchema = z.discriminatedUnion('kind', [
  responseObject({ kind: z.literal('site') }),
  responseObject({ kind: z.literal('pages'), page_count: z.number().int() }),
  responseObject({ kind: z.literal('page'), site_url_id: uuid() }),
]);
export const siteCrawlListItemSchema = siteCrawlSchema.extend({ run: crawlRunSchema });
export const siteCrawlListPageSchema = cursorPageSchema(siteCrawlListItemSchema);

export const monitoredQuotaSchema = responseObject({
  used: z.number().int(),
  limit: z.number().int(),
});

export type InventoryPage = z.infer<typeof inventoryPageSchema>;
export type SiteCrawlListPage = z.infer<typeof siteCrawlListPageSchema>;
export type SiteCrawlListItem = z.infer<typeof siteCrawlListItemSchema>;
