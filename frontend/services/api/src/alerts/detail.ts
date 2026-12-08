import { z } from 'zod';

const threshold = z.number().nullable();
const change = { audit_id: z.uuid(), previous: z.number(), current: z.number(), threshold };

export const alertDetailSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('visibility_drop'), ...change }),
  z.object({ kind: z.literal('share_of_voice_drop'), ...change }),
  z.object({ kind: z.literal('sentiment_shift'), ...change }),
  z.object({
    kind: z.literal('new_competitor'),
    audit_id: z.uuid(),
    names: z.array(z.string()),
    total: z.int(),
    threshold,
  }),
  z.object({
    kind: z.literal('contradicted_fact'),
    audit_id: z.uuid(),
    names: z.array(z.string()),
    total: z.int(),
    threshold,
  }),
  z.object({
    kind: z.literal('new_objection'),
    origin: z.enum(['probe', 'customer_voice']),
    names: z.array(z.string()),
    total: z.int(),
    threshold,
  }),
  z.object({
    kind: z.literal('crawler_errors'),
    reporting_date: z.iso.date(),
    errors: z.int(),
    requests: z.int(),
    threshold,
  }),
  z.object({
    kind: z.literal('log_source_stalled'),
    source_name: z.string(),
    reason: z.string(),
    threshold,
  }),
  z.object({
    kind: z.literal('run_failed'),
    run: z.enum(['audit', 'probe', 'customer_voice']),
    run_id: z.uuid(),
    error: z.string(),
    threshold,
  }),
  z.object({
    kind: z.literal('crawl_failed'),
    crawl_id: z.uuid(),
    error: z.string(),
    threshold,
  }),
]);
export type AlertDetail = z.infer<typeof alertDetailSchema>;

type AlertSourceKind =
  | 'audit'
  | 'probe_launch'
  | 'customer_voice_run'
  | 'site_crawl'
  | 'crawl_log_source'
  | 'crawl_logs';

export type Finding = {
  sourceKind: AlertSourceKind;
  sourceId: string;
  dedupeKey: string;
  subjectIds: readonly string[];
  detail: AlertDetail;
};
