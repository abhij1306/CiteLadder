import { commerceMarketplacesSchema } from '@citeladder/contracts/commerce-suite';
import { sql } from 'kysely';
import { z } from 'zod';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { holderRows, scopedSlots } from './products.ts';
import type { CommerceScope } from './reads.ts';

const HOLDER = sql.lit(0);
const PLACED = sql.lit(1);
const FIRST = sql.lit(2);

const rowSchema = z.object({
  executions: z.number().int(),
  prompt_total: z.number().int(),
  prompts_in_top: z.number().int(),
  merchants: commerceMarketplacesSchema.shape.merchants,
  prompts: commerceMarketplacesSchema.shape.prompts,
});

const limits = policy.commerce.marketplaces;

export function marketplacesSql(scope: CommerceScope, query: { windowDays: number }) {
  const ws = scope.workspaceId;
  const slotsInScope = scopedSlots(scope, {
    windowDays: query.windowDays,
    engine: null,
    promptSet: null,
  });
  const holders = holderRows(scope, { source: 'all', category: null });
  return sql<unknown>`
    WITH ${slotsInScope},
    holders AS (${holders}),
    asked AS (
      SELECT DISTINCT sp.task_id, coalesce(s.prompt_id::text, s.text) AS prompt_key,
             s.prompt_id, s.text, tp.name AS topic
      FROM scoped_passes sp
      JOIN audit_prompt_snapshots s ON s.id = sp.prompt_snapshot_id AND s.audit_id = sp.audit_id
      LEFT JOIN prompts pr ON pr.id = s.prompt_id AND pr.workspace_id = ${ws}
      LEFT JOIN topics tp ON tp.id = pr.topic_id AND tp.workspace_id = ${ws}
    ),
    -- A fresh audit is estimated at one row, and joining its rows to the holders then rescans
    -- the catalog once per row. A window over both sets is linear whatever the estimate.
    named_holders AS (
      SELECT holder_id, kind, nullif(min(btrim(brand)) OVER same_brand, '') AS brand,
             bool_or(kind = 'owned') OVER same_brand AS brand_owned
      FROM holders WINDOW same_brand AS (PARTITION BY lower(btrim(brand)))
    ),
    held AS (
      SELECT f.source, f.task_id, f.domain, f.rank, max(f.kind) OVER same_holder AS kind,
             max(f.brand) OVER same_holder AS brand,
             bool_or(f.brand_owned) OVER same_holder AS brand_owned
      FROM (
        SELECT ${HOLDER}::int AS source, holder_id, kind, brand, brand_owned, NULL::uuid AS task_id,
               NULL::text AS domain, NULL::int AS rank
        FROM named_holders
        UNION ALL
        SELECT ${PLACED}, o.holder_id, NULL, NULL, NULL, o.task_id, o.merchant_domain,
               CASE WHEN o.order_observable THEN o.rank END
        FROM observed o
        WHERE o.holder_id IS NOT NULL AND o.merchant_domain <> '' AND EXISTS (
          SELECT 1 FROM unnest(${sql.val(limits.retailer_domains)}::text[]) AS r(domain)
          WHERE o.merchant_domain = r.domain OR o.merchant_domain LIKE '%.' || r.domain
        )
        UNION ALL
        SELECT ${FIRST}, s.holder_id, NULL, NULL, NULL, s.task_id, NULL, s.best_rank
        FROM slots s WHERE s.best_rank = 1
      ) f
      WINDOW same_holder AS (PARTITION BY f.holder_id)
    ),
    placed AS MATERIALIZED (
      SELECT f.*, max(f.asked_key) OVER (PARTITION BY f.task_id) AS prompt_key
      FROM (
        SELECT h.*, NULL::text AS asked_key FROM held h
        WHERE h.source <> ${HOLDER} AND h.kind IS NOT NULL
        UNION ALL
        SELECT ${HOLDER}, a.task_id, NULL, NULL, NULL, NULL, NULL, a.prompt_key FROM asked a
      ) f
    ),
    merchants AS (
      SELECT domain, count(DISTINCT task_id)::int AS answers FROM placed
      WHERE source = ${PLACED}
      GROUP BY domain ORDER BY answers DESC, domain LIMIT ${limits.merchant_limit}
    ),
    cells AS MATERIALIZED (
      SELECT p.prompt_key, p.domain, min(p.rank)::int AS rank
      FROM placed p
      WHERE p.source = ${PLACED} AND p.kind = 'owned'
        AND p.domain IN (SELECT domain FROM merchants)
      GROUP BY p.prompt_key, p.domain
    ),
    leaders AS MATERIALIZED (
      SELECT DISTINCT ON (p.prompt_key) p.prompt_key, p.brand, p.brand_owned AS owned
      FROM placed p
      WHERE p.source = ${FIRST} AND p.brand IS NOT NULL
      GROUP BY p.prompt_key, p.brand, p.brand_owned
      ORDER BY p.prompt_key, count(DISTINCT p.task_id) DESC, p.brand
    ),
    prompt_rows AS MATERIALIZED (
      SELECT f.prompt_key,
             (array_agg(f.prompt_id) FILTER (WHERE f.task_id IS NOT NULL))[1] AS prompt_id,
             min(f.text) AS text, min(f.topic) AS topic,
             count(DISTINCT f.task_id)::int AS answers, min(f.rank) AS best
      FROM (
        SELECT prompt_key, prompt_id, text, topic, task_id, NULL::int AS rank FROM asked
        UNION ALL
        SELECT prompt_key, NULL, NULL, NULL, NULL, rank FROM cells
      ) f GROUP BY f.prompt_key
    )
    SELECT e.n AS executions,
      (SELECT count(*) FROM prompt_rows)::int AS prompt_total,
      (SELECT count(*) FROM prompt_rows WHERE best <= ${limits.top_rank})::int AS prompts_in_top,
      (SELECT coalesce(json_agg(json_build_object('domain', m.domain, 'answers', m.answers,
                'named', EXISTS (SELECT 1 FROM cells c WHERE c.domain = m.domain))
              ORDER BY m.answers DESC, m.domain), '[]'::json) FROM merchants m) AS merchants,
      (SELECT coalesce(json_agg(json_build_object(
                'prompt_id', r.prompt_id, 'text', r.text, 'topic', r.topic, 'answers', r.answers,
                'ranks', (SELECT coalesce(json_agg(json_build_object('domain', c.domain,
                            'rank', c.rank) ORDER BY c.domain), '[]'::json)
                          FROM cells c WHERE c.prompt_key = r.prompt_key),
                'leader', (SELECT json_build_object('brand', l.brand, 'owned', l.owned)
                           FROM leaders l WHERE l.prompt_key = r.prompt_key))
              ORDER BY r.best NULLS LAST, r.answers DESC, r.text), '[]'::json)
        FROM (SELECT * FROM prompt_rows
              ORDER BY best NULLS LAST, answers DESC, text LIMIT ${limits.prompt_limit}) r)
        AS prompts
    FROM executions e
  `;
}

export async function marketplaces(
  db: Database,
  scope: CommerceScope,
  query: { windowDays: number },
) {
  const result = await marketplacesSql(scope, query).execute(db);
  const row = rowSchema.parse(result.rows[0]);
  return commerceMarketplacesSchema.parse({
    window_days: query.windowDays,
    top_rank: limits.top_rank,
    ...row,
  });
}
