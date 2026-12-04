import { z } from 'zod';

const count = z.number().int().nonnegative();
const share = z.number().min(0).max(1);

export const webAnalyticsRangeSchema = z.enum(['30d', '90d', '1y']);

export const webAnalyticsBreakdownKindSchema = z.enum([
  'channel',
  'source',
  'medium',
  'campaign',
  'term',
  'content',
  'page',
  'country',
  'city',
  'browser',
  'operating_system',
  'device',
]);

export const webAnalyticsRowSchema = z.object({
  key: z.string(),
  label: z.string(),
  visitors: count.nullable(),
  visits: count,
  views: count.nullable(),
  engagement_rate: share.nullable(),
});

const readyBreakdownSchema = z.object({
  kind: z.literal('ready'),
  rows: z.array(webAnalyticsRowSchema),
  total_rows: count,
  capped: z.boolean(),
});

const webAnalyticsBreakdownSchema = z.discriminatedUnion('kind', [
  readyBreakdownSchema,
  z.object({ kind: z.literal('not_synced') }),
]);

const trendPointSchema = z.object({
  date: z.iso.date(),
  visitors: count.nullable(),
  visits: count.nullable(),
  views: count.nullable(),
});

const webAnalyticsSeriesSchema = z.object({
  key: z.string(),
  label: z.string(),
  visits: z.array(count.nullable()),
});

const totalsSchema = z.object({
  visitors: count.nullable(),
  visits: count.nullable(),
  views: count.nullable(),
  engagement_rate: share.nullable(),
  average_session_seconds: z.number().nonnegative().nullable(),
});

export const webAnalyticsReportSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('not_synced'),
    project_id: z.uuid(),
    range: webAnalyticsRangeSchema,
  }),
  z.object({
    kind: z.literal('ready'),
    project_id: z.uuid(),
    range: webAnalyticsRangeSchema,
    window_start: z.iso.date(),
    window_end: z.iso.date(),
    synced_at: z.iso.datetime({ offset: true }).nullable(),
    capped: z.boolean(),
    channel: z.string().nullable(),
    channel_options: z.array(z.string()),
    totals: totalsSchema,
    trend: z.array(trendPointSchema),
    channel_trend: z.array(webAnalyticsSeriesSchema),
    source_trend: z.array(webAnalyticsSeriesSchema),
    breakdowns: z.record(webAnalyticsBreakdownKindSchema, webAnalyticsBreakdownSchema),
  }),
]);

export const webAnalyticsPathSchema = z.enum([
  '/web-analytics',
  '/web-analytics/sources',
  '/web-analytics/geography',
  '/web-analytics/systems',
]);

export const webAnalyticsViewInputSchema = z.object({
  name: z.string().trim().min(1).max(80),
  range: webAnalyticsRangeSchema,
  channel: z.string().min(1).max(128).nullable(),
  path: webAnalyticsPathSchema,
  tab: z.string().max(32).nullable(),
});

export const webAnalyticsViewSchema = webAnalyticsViewInputSchema.extend({
  id: z.uuid(),
  created_at: z.iso.datetime({ offset: true }),
});

export const webAnalyticsViewListSchema = z.object({
  items: z.array(webAnalyticsViewSchema),
});
