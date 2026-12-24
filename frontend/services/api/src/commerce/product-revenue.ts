import { sql } from 'kysely';

import type { ProductQuery } from './products.ts';
import type { CommerceScope } from './reads.ts';

const NOTHING = sql``;

export function revenueRows(scope: CommerceScope, query: ProductQuery) {
  const ws = scope.workspaceId,
    project = scope.projectId,
    days = query.windowDays;
  const until = query.until ? sql`AND d.reporting_date <= ${query.until}::date` : NOTHING;
  return sql`
    revenue_window AS MATERIALIZED (
      SELECT max(d.reporting_date) AS end_day, max(d.reporting_date) - ${days - 1}::int AS start_day
      FROM ga4_item_revenue_days d
      WHERE d.workspace_id = ${ws} AND d.project_id = ${project} AND d.complete ${until}
    ),
    revenue_days AS MATERIALIZED (
      SELECT CASE WHEN count(*) FILTER (WHERE d.complete) = ${days}
                   AND count(DISTINCT d.currency_code) = 1 AND bool_and(d.currency_code IS NOT NULL)
                   AND sum(d.item_rows) > 0
              THEN min(d.currency_code) END AS currency
      FROM revenue_window w
      JOIN ga4_item_revenue_days d ON d.workspace_id = ${ws} AND d.project_id = ${project}
        AND d.reporting_date BETWEEN w.start_day AND w.end_day
    ),
    item_revenue AS MATERIALIZED (
      SELECT r.item_id, sum(r.ai_item_revenue) AS amount
      FROM revenue_window w
      JOIN ga4_item_revenue_daily r ON r.workspace_id = ${ws} AND r.project_id = ${project}
        AND r.reporting_date BETWEEN w.start_day AND w.end_day
      GROUP BY r.item_id
    ),
    sku_owners AS MATERIALIZED (
      SELECT (array_agg(s.product_id))[1] AS product_id, max(i.amount) AS amount
      FROM (
        SELECT p.id AS product_id, p.sku FROM commerce_products p
        WHERE p.workspace_id = ${ws} AND p.project_id = ${project} AND coalesce(p.sku, '') <> ''
        UNION
        SELECT p.id, v.value ->> 'sku' FROM commerce_products p
        CROSS JOIN LATERAL jsonb_array_elements(p.variants) v
        WHERE p.workspace_id = ${ws} AND p.project_id = ${project}
          AND coalesce(v.value ->> 'sku', '') <> ''
      ) s
      LEFT JOIN item_revenue i ON i.item_id = s.sku
      GROUP BY s.sku HAVING count(DISTINCT s.product_id) = 1
    ),
    product_revenue AS MATERIALIZED (
      SELECT so.product_id, coalesce(sum(so.amount), 0) AS amount
      FROM sku_owners so GROUP BY so.product_id
    )`;
}
