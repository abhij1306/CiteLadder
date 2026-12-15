import { commerceMarketplacesSchema } from '@citeladder/contracts/commerce-suite';
import { sql } from 'kysely';
import { z } from 'zod';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { holderRows, scopedSlots } from './products.ts';
import type { CommerceScope } from './reads.ts';

const rowSchema = z.object({
  executions: z.number().int(),
  prompt_total: z.number().int(),
  prompts_in_top: z.number().int(),
  merchants: commerceMarketplacesSchema.shape.merchants,
  prompts: commerceMarketplacesSchema.shape.prompts,
});

export async function marketplaces(
  db: Database,
  scope: CommerceScope,
  query: { windowDays: number },
) {
  const limits = policy.commerce.marketplaces;
  const ws = scope.workspaceId;
  const slotsInScope = scopedSlots(scope, {
    windowDays: query.windowDays,
    engine: null,
    promptSet: null,
  });
  const holders = holderRows(scope, { source: 'all', category: null });
  const result = await sql<unknown>`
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
    placed AS (
      SELECT o.task_id, o.merchant_domain AS domain, h.kind,
             CASE WHEN o.order_observable THEN o.rank END AS rank
      FROM observed o JOIN holders h ON h.holder_id = o.holder_id
      WHERE o.merchant_domain <> '' AND EXISTS (
        SELECT 1 FROM unnest(${sql.val(limits.retailer_domains)}::text[]) AS r(domain)
        WHERE o.merchant_domain = r.domain OR o.merchant_domain LIKE '%.' || r.domain
      )
    ),
    merchants AS (
      SELECT domain, count(DISTINCT task_id)::int AS answers FROM placed
      GROUP BY domain ORDER BY answers DESC, domain LIMIT ${limits.merchant_limit}
    ),
    cells AS (
      SELECT a.prompt_key, p.domain, min(p.rank)::int AS rank
      FROM placed p JOIN asked a ON a.task_id = p.task_id
      WHERE p.kind = 'owned' AND p.domain IN (SELECT domain FROM merchants)
      GROUP BY a.prompt_key, p.domain
    ),
    brand_names AS (
      SELECT lower(btrim(brand)) AS brand_key, min(btrim(brand)) AS brand,
             bool_or(kind = 'owned') AS owned
      FROM holders WHERE btrim(brand) <> '' GROUP BY 1
    ),
    leaders AS (
      SELECT DISTINCT ON (a.prompt_key) a.prompt_key, n.brand, n.owned
      FROM slots s
      JOIN holders h ON h.holder_id = s.holder_id
      JOIN asked a ON a.task_id = s.task_id
      JOIN brand_names n ON n.brand_key = lower(btrim(h.brand))
      WHERE s.best_rank = 1
      GROUP BY a.prompt_key, n.brand, n.owned
      ORDER BY a.prompt_key, count(DISTINCT s.task_id) DESC, n.brand
    ),
    prompt_rows AS (
      SELECT a.prompt_key, (array_agg(a.prompt_id))[1] AS prompt_id, min(a.text) AS text,
             min(a.topic) AS topic, count(DISTINCT a.task_id)::int AS answers,
             (SELECT min(c.rank) FROM cells c WHERE c.prompt_key = a.prompt_key) AS best
      FROM asked a GROUP BY a.prompt_key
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
  `.execute(db);
  const row = rowSchema.parse(result.rows[0]);
  return commerceMarketplacesSchema.parse({
    window_days: query.windowDays,
    top_rank: limits.top_rank,
    ...row,
  });
}
