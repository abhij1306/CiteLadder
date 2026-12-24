import { sql } from 'kysely';
import { z } from 'zod';

import { policy } from '../../config.ts';

const limits = policy.site_health.link_metrics;
const diagnosticsReadSchema = z.object({
  rows: z.array(z.unknown()),
  counts: z.record(z.string(), z.number().int()),
});

const findings = sql.ref('site_page_link_metrics.anchor_diagnostics');
const list = sql`case jsonb_typeof(${findings}) when 'array' then ${findings} else '[]'::jsonb end`;
const totals = sql`coalesce(${sql.ref('site_page_link_metrics.anchor_diagnostic_counts')},
  (select jsonb_object_agg(kind, total)
    from (select item ->> 'kind' as kind, count(*) as total
      from jsonb_array_elements(${list}) item group by 1) kinds), '{}'::jsonb)`;

export const anchorCountsSql = sql<unknown>`jsonb_build_object('rows', '[]'::jsonb,
  'counts', ${totals})`;

export function anchorDiagnosticsSql(pages: number) {
  const chars = Math.floor(limits.diagnostic_read_chars / Math.max(1, pages));
  return sql<unknown>`jsonb_build_object('counts', ${totals}, 'rows',
    (select coalesce(jsonb_agg(item order by position), '[]'::jsonb)
      from (select item, position, sum(length(item::text)) over (order by position) as chars
        from jsonb_array_elements(${list}) with ordinality as entries(item, position)) read
      where position <= ${limits.diagnostic_read_rows} and chars <= ${chars}))`;
}

export function readDiagnostics(value: unknown) {
  const { rows, counts } = diagnosticsReadSchema.parse(value);
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
  return { rows, counts, truncated: rows.length < total };
}
