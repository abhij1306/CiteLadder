import {
  commerceProductContextSchema,
  commerceProductListSchema,
} from '@citeladder/contracts/commerce-suite';
import { sql } from 'kysely';
import { z } from 'zod';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { listedCompetitor, productMetrics, scopedSlots, type ProductQuery } from './products.ts';
import type { CommerceScope } from './reads.ts';

const contextRowSchema = z.object({
  holder_id: z.uuid(),
  image_url: commerceProductContextSchema.shape.image_url,
  summary: commerceProductContextSchema.shape.summary,
  competing: commerceProductContextSchema.shape.competing,
  fan_out: commerceProductContextSchema.shape.fan_out,
});

type PageHolder = Readonly<{ holder_id: string; kind: string; brand: string }>;

async function productContext(
  db: Database,
  scope: CommerceScope,
  { query, holders }: Readonly<{ query: ProductQuery; holders: readonly PageHolder[] }>,
) {
  if (!holders.length) return new Map<string, z.infer<typeof commerceProductContextSchema>>();
  const ws = scope.workspaceId,
    project = scope.projectId,
    limit = policy.commerce.products.context_limit;
  const result = await sql<unknown>`
    WITH ${scopedSlots(scope, query)},
    page AS (
      SELECT * FROM unnest(${holders.map((h) => h.holder_id)}::uuid[],
                           ${holders.map((h) => h.kind === 'owned')}::boolean[],
                           ${holders.map((h) => h.brand.toLowerCase())}::text[])
        AS page(holder_id, owned, brand_key)
    ),
    rivals AS MATERIALIZED (
      SELECT p.id AS holder_id, p.name, p.brand, p.canonical_url AS url, true AS owned FROM commerce_products p
      WHERE p.workspace_id = ${ws} AND p.project_id = ${project} AND p.lifecycle_state = 'active'
        AND (p.id IN (SELECT holder_id FROM slots)) IS TRUE
      UNION ALL
      SELECT c.id, c.product_name, c.brand_name, c.canonical_url, false FROM commerce_competitor_candidates c
      WHERE c.workspace_id = ${ws} AND c.project_id = ${project} AND ${listedCompetitor('c')}
        AND (c.id IN (SELECT holder_id FROM slots)) IS TRUE
    ),
    page_slots AS MATERIALIZED (
      SELECT pg.holder_id, pg.brand_key, pg.owned, s.task_id
      FROM page pg JOIN slots s ON s.holder_id = pg.holder_id
    ),
    shared AS MATERIALIZED (
      -- The full joins read the slots and the rivals once, also while the statistics count a new run
      -- as one row.
      SELECT * FROM (
        SELECT ps.holder_id, ps.brand_key, ps.owned, ps.task_id, s.holder_id AS rival
        FROM page_slots ps FULL JOIN slots s ON s.task_id = ps.task_id OFFSET 0
      ) both_named WHERE holder_id IS NOT NULL AND rival <> holder_id
    ),
    pairs AS (
      SELECT * FROM (
        SELECT sh.holder_id, sh.brand_key, r.holder_id AS rival, r.name, r.brand, r.url, sh.task_id,
               sh.owned AND r.owned AS both_owned
        FROM shared sh FULL JOIN rivals r ON r.holder_id = sh.rival OFFSET 0
      ) pair WHERE holder_id IS NOT NULL AND rival IS NOT NULL AND NOT both_owned
    )
    SELECT pg.holder_id,
      nullif(cp.image_url, '') AS image_url,
      coalesce(left(cp.description, ${policy.commerce.products.summary_chars}), '') AS summary,
      json_build_object('products', prod.products, 'product_count', prod.n,
                        'brands', br.brands, 'brand_count', br.n) AS competing,
      json_build_object('top', fo.top, 'total', fo.n, 'reported', (
        SELECT count(DISTINCT s.task_id)::int FROM slots s
        JOIN response_analyses ra ON ra.task_id = s.task_id AND ra.workspace_id = ${ws}
        WHERE s.holder_id = pg.holder_id AND ra.fanout_state IN ('queries_available', 'no_search'))) AS fan_out
    FROM page pg
    LEFT JOIN commerce_products cp
      ON pg.owned AND cp.id = pg.holder_id AND cp.workspace_id = ${ws} AND cp.project_id = ${project}
    LEFT JOIN LATERAL (
      SELECT count(*)::int AS seen FROM slots s WHERE s.holder_id = pg.holder_id
    ) mine ON true
    LEFT JOIN LATERAL (
      SELECT coalesce(json_agg(json_build_object('holder_id', x.rival, 'name', x.name, 'brand', x.brand,
                                              'website_url', nullif(x.url, ''))
                               ORDER BY x.i) FILTER (WHERE x.i <= ${limit}), '[]'::json) AS products,
             count(*)::int AS n
      FROM (SELECT p.rival, p.name, p.brand, p.url,
                   row_number() OVER (ORDER BY count(*) DESC, p.name, p.rival) AS i
            FROM pairs p WHERE p.holder_id = pg.holder_id
            GROUP BY p.rival, p.name, p.brand, p.url) x
    ) prod ON true
    LEFT JOIN LATERAL (
      SELECT coalesce(json_agg(json_build_object('brand', x.brand, 'share', x.tasks::float8 / mine.seen,
                                              'website_url', x.url)
                               ORDER BY x.i) FILTER (WHERE x.i <= ${limit}), '[]'::json) AS brands,
             count(*)::int AS n
      FROM (SELECT min(p.brand) AS brand, min(nullif(p.url, '')) AS url, count(DISTINCT p.task_id) AS tasks,
                   row_number() OVER (ORDER BY count(DISTINCT p.task_id) DESC, lower(p.brand)) AS i
            FROM pairs p
            WHERE p.holder_id = pg.holder_id AND p.brand ~ '[^[:space:]]'
              AND lower(p.brand) <> p.brand_key
            GROUP BY lower(p.brand)) x
    ) br ON true
    LEFT JOIN LATERAL (
      SELECT (array_agg(q.query ORDER BY q.n DESC, q.query))[1] AS top, count(*)::int AS n
      FROM (SELECT f.query, count(DISTINCT ra.task_id) AS n
            FROM slots s
            JOIN response_analyses ra ON ra.task_id = s.task_id AND ra.workspace_id = ${ws}
            CROSS JOIN LATERAL unnest(ra.fanout_queries) AS f(query)
            WHERE s.holder_id = pg.holder_id AND f.query ~ '[^[:space:]]'
            GROUP BY f.query) q
    ) fo ON true
  `.execute(db);
  return new Map(
    result.rows.map((row) => {
      const { holder_id, ...context } = contextRowSchema.parse(row);
      return [holder_id, context];
    }),
  );
}

export async function productList(db: Database, scope: CommerceScope, query: ProductQuery) {
  const page = await productMetrics(db, scope, query);
  const context = await productContext(db, scope, { query, holders: page.items });
  return commerceProductListSchema.parse({
    ...page,
    items: page.items.map((row) => ({ ...row, ...context.get(row.holder_id) })),
  });
}
