import { commerceProductDetailSchema } from '@citeladder/contracts/commerce-suite';
import { sql } from 'kysely';
import { z } from 'zod';

import { policy } from '../config.ts';
import { citedDomain } from '../analysis/unresolved-sources.ts';
import type { Database } from '../db/database.ts';
import { utcTextOf, wireUtc } from '../db/timestamps.ts';
import { productCategories } from './catalog-store.ts';
import {
  holderKindSchema,
  listedCompetitor,
  productMetrics,
  scopedSlots,
  type ExecutionScope,
} from './products.ts';
import { commerceMissing, targetActions, type CommerceScope } from './reads.ts';
import { merchantCenterPanel } from './merchant-center.ts';
import { MERCHANT_LABEL, merchantSeen, RATING_OF, ratedRows } from './shelf-read-sql.ts';

const count = z.number().int();
const ranksSchema = commerceProductDetailSchema.shape.ranks;
const sectionsSchema = z.object({
  ranks: ranksSchema,
  competing: z.array(
    z.object({
      holder_id: z.uuid(),
      kind: holderKindSchema,
      name: z.string(),
      brand: z.string(),
      shared: count,
      ahead: count,
      position: z.number().nullable(),
      ranks: ranksSchema,
      rating: commerceProductDetailSchema.shape.product.shape.rating,
    }),
  ),
  merchants: z.array(z.object({ name: z.string(), count })),
  sources: z.array(z.object({ url: z.string(), title: z.string(), domain: z.string(), count })),
  fan_out_queries: z.array(z.object({ query: z.string(), count })),
  prompts: z.array(
    z.object({
      prompt_id: z.uuid().nullable(),
      text: z.string(),
      executions: count,
      appearances: count,
      ordered: count,
      wins: count,
      position: z.number().nullable(),
    }),
  ),
  answers: z.array(
    z.object({
      task_id: z.uuid(),
      audit_id: z.uuid(),
      prompt_id: z.uuid().nullable(),
      prompt_text: z.string(),
      engine: z.string(),
      completed_at: z.string(),
      rank: z.number().int().nullable(),
    }),
  ),
  answer_total: count,
  trend: z.array(
    z.object({
      date: z.string(),
      executions: count,
      appearances: count,
      ordered: count,
      wins: count,
    }),
  ),
  rank_split: commerceProductDetailSchema.shape.rank_split,
  description: z.string().nullable(),
  image_url: z.string().nullable(),
});

const ratio = (part: number, whole: number) => (whole > 0 ? part / whole : null);

function outcome(rank: number | null) {
  if (rank === null) return 'unranked';
  return rank === 1 ? 'won' : 'lost';
}

async function sections(
  db: Database,
  scope: CommerceScope,
  executions: ExecutionScope,
  holder: string,
) {
  const ws = scope.workspaceId,
    project = scope.projectId;
  const {
    list_limit: list,
    prompt_limit: prompts,
    answer_limit: answers,
  } = policy.commerce.products.detail;
  const result = await sql<unknown>`
    WITH ${scopedSlots(scope, executions)},
    ${merchantSeen()},
    ${ratedRows()},
    mine AS (SELECT task_id, best_rank FROM slots WHERE holder_id = ${holder}),
    tasks AS (
      SELECT DISTINCT sp.task_id, sp.audit_id, sp.logical_engine, sp.completed_at,
             s.prompt_id, s.text AS prompt_text
      FROM scoped_passes sp
      JOIN audit_prompt_snapshots s ON s.id = sp.prompt_snapshot_id AND s.audit_id = sp.audit_id
    ),
    analyses AS (
      SELECT ra.id, ra.task_id, ra.fanout_queries
      FROM response_analyses ra JOIN mine m ON m.task_id = ra.task_id
      WHERE ra.workspace_id = ${ws}
    ),
    targeted AS (
      SELECT pt.prompt_id FROM commerce_prompt_targets pt
      WHERE pt.workspace_id = ${ws} AND pt.project_id = ${project}
        AND ((pt.target_kind = 'product' AND pt.target_id = ${holder})
          OR (pt.target_kind = 'category' AND pt.target_id IN (
            SELECT m.category_id FROM commerce_product_categories m
            WHERE m.workspace_id = ${ws} AND m.project_id = ${project}
              AND m.product_id = ${holder})))
    )
    SELECT
      (SELECT coalesce(json_agg(c ORDER BY c.shared DESC, c.name, c.holder_id), '[]'::json) FROM (
        SELECT o.holder_id, o.shared, o.ahead, o.position, o.ranks,
               (SELECT ${RATING_OF} FROM rated r WHERE r.holder_id = o.holder_id) AS rating,
               coalesce(p.name, cc.product_name) AS name, coalesce(p.brand, cc.brand_name) AS brand,
               CASE WHEN p.id IS NOT NULL THEN 'owned'
                    WHEN cc.state = 'approved' THEN 'approved_competitor'
                    ELSE 'ai_observed_competitor' END AS kind
        FROM (
          SELECT s.holder_id, count(*)::int AS shared,
                 count(*) FILTER (WHERE s.best_rank IS NOT NULL
                   AND (m.best_rank IS NULL OR s.best_rank < m.best_rank))::int AS ahead,
                 avg(s.best_rank)::float8 AS position,
                 CASE WHEN count(s.best_rank) > 0 THEN json_build_object('best', min(s.best_rank),
                   'median', percentile_cont(0.5) WITHIN GROUP (ORDER BY s.best_rank),
                   'worst', max(s.best_rank)) END AS ranks
          FROM slots s JOIN mine m ON m.task_id = s.task_id
          WHERE s.holder_id <> ${holder}
          GROUP BY s.holder_id
        ) o
        LEFT JOIN commerce_products p
          ON p.id = o.holder_id AND p.workspace_id = ${ws} AND p.project_id = ${project}
          AND p.lifecycle_state = 'active'
          AND NOT EXISTS (SELECT 1 FROM commerce_products own
            WHERE own.id = ${holder} AND own.workspace_id = ${ws} AND own.project_id = ${project})
        LEFT JOIN commerce_competitor_candidates cc
          ON cc.id = o.holder_id AND cc.workspace_id = ${ws} AND cc.project_id = ${project}
          AND ${listedCompetitor('cc')}
        WHERE p.id IS NOT NULL OR cc.id IS NOT NULL
        ORDER BY o.shared DESC, name, o.holder_id
        LIMIT ${list}
      ) c) AS competing,
      (SELECT coalesce(json_agg(json_build_object('name', d.name, 'count', d.n)
                                ORDER BY d.n DESC, d.name), '[]'::json) FROM (
        SELECT ${MERCHANT_LABEL} AS name, count(DISTINCT task_id)::int AS n
        FROM merchant_seen WHERE holder_id = ${holder}
        GROUP BY key ORDER BY n DESC, name LIMIT ${list}
      ) d) AS merchants,
      (SELECT coalesce(json_agg(json_build_object(
                'url', u.url, 'title', u.title, 'domain', u.domain, 'count', u.n)
              ORDER BY u.n DESC, u.url), '[]'::json) FROM (
        SELECT c.url, max(c.title) AS title, max(${citedDomain('c')}) AS domain,
               count(DISTINCT a.task_id)::int AS n
        FROM citations c JOIN analyses a ON a.id = c.analysis_id
        WHERE c.workspace_id = ${ws} AND c.url <> ''
        GROUP BY c.url ORDER BY n DESC, c.url LIMIT ${list}
      ) u) AS sources,
      (SELECT coalesce(json_agg(json_build_object('query', q.query, 'count', q.n)
                                ORDER BY q.n DESC, q.query), '[]'::json) FROM (
        SELECT f.query, count(DISTINCT a.task_id)::int AS n
        FROM analyses a CROSS JOIN LATERAL unnest(a.fanout_queries) AS f(query)
        WHERE f.query <> ''
        GROUP BY f.query ORDER BY n DESC, f.query LIMIT ${list}
      ) q) AS fan_out_queries,
      (SELECT coalesce(json_agg(pr ORDER BY pr.appearances DESC, pr.executions DESC, pr.text), '[]'::json)
       FROM (
        SELECT (array_agg(t.prompt_id))[1] AS prompt_id, min(t.prompt_text) AS text,
               count(*)::int AS executions, count(m.task_id)::int AS appearances,
               count(m.best_rank)::int AS ordered,
               count(*) FILTER (WHERE m.best_rank = 1)::int AS wins,
               avg(m.best_rank)::float8 AS position
        FROM tasks t LEFT JOIN mine m ON m.task_id = t.task_id
        GROUP BY coalesce(t.prompt_id::text, t.prompt_text)
        HAVING count(m.task_id) > 0 OR bool_or(t.prompt_id IN (SELECT prompt_id FROM targeted))
        ORDER BY appearances DESC, executions DESC, text LIMIT ${prompts}
      ) pr) AS prompts,
      (SELECT coalesce(json_agg(json_build_object(
                'task_id', a.task_id, 'audit_id', a.audit_id, 'prompt_id', a.prompt_id,
                'prompt_text', a.prompt_text,
                'engine', a.logical_engine, 'completed_at', a.completed_at, 'rank', a.best_rank)
              ORDER BY a.completed_at DESC, a.task_id), '[]'::json) FROM (
        SELECT t.task_id, t.audit_id, t.prompt_id, t.prompt_text, t.logical_engine,
               ${utcTextOf(sql.ref('t.completed_at'))} AS completed_at, m.best_rank
        FROM mine m JOIN tasks t ON t.task_id = m.task_id
        ORDER BY t.completed_at DESC, t.task_id LIMIT ${answers}
      ) a) AS answers,
      (SELECT count(*)::int FROM mine) AS answer_total,
      (SELECT coalesce(json_agg(d ORDER BY d.date), '[]'::json) FROM (
        SELECT to_char(t.completed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date,
               count(*)::int AS executions, count(m.task_id)::int AS appearances,
               count(m.best_rank)::int AS ordered,
               count(*) FILTER (WHERE m.best_rank = 1)::int AS wins
        FROM tasks t LEFT JOIN mine m ON m.task_id = t.task_id
        GROUP BY 1
      ) d) AS trend,
      (SELECT json_build_object(
                'first', count(*) FILTER (WHERE best_rank = 1),
                'second', count(*) FILTER (WHERE best_rank = 2),
                'third', count(*) FILTER (WHERE best_rank = 3),
                'lower', count(*) FILTER (WHERE best_rank > 3)) FROM mine) AS rank_split,
      (SELECT CASE WHEN count(best_rank) > 0 THEN json_build_object('best', min(best_rank),
                   'median', percentile_cont(0.5) WITHIN GROUP (ORDER BY best_rank),
                   'worst', max(best_rank)) END FROM mine) AS ranks,
      (SELECT p.description FROM commerce_products p
       WHERE p.id = ${holder} AND p.workspace_id = ${ws} AND p.project_id = ${project}) AS description,
      (SELECT o.observed_image_url FROM commerce_recommendation_observations o
       WHERE o.workspace_id = ${ws} AND o.project_id = ${project}
         AND (o.product_id = ${holder} OR o.competitor_candidate_id IN (
           SELECT candidate_id FROM competitor_holders WHERE holder_id = ${holder}))
         AND coalesce(o.observed_image_url, '') <> ''
       ORDER BY o.created_at DESC, o.id DESC LIMIT 1) AS image_url
  `.execute(db);
  return sectionsSchema.parse(result.rows[0]);
}

const catalogSchema = commerceProductDetailSchema.shape.product.shape.catalog.unwrap();

async function catalogRecord(db: Database, scope: CommerceScope, holder: string) {
  const [product, categories] = await Promise.all([
    db
      .selectFrom('commerce_products')
      .select(['lifecycle_state', 'price', 'currency', 'sku', 'gtin', 'mpn', 'image_url'])
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .where('id', '=', holder)
      .executeTakeFirstOrThrow(),
    productCategories(db, scope, holder).select('c.name').orderBy('c.name').execute(),
  ]);
  return catalogSchema.parse({
    lifecycle_state: product.lifecycle_state,
    price: product.price === null ? null : Number(product.price),
    currency: product.currency,
    sku: product.sku ?? '',
    gtin: product.gtin ?? '',
    mpn: product.mpn ?? '',
    image_url: product.image_url,
    categories: categories.map((row) => row.name),
  });
}

const rated = <
  T extends { executions: number; appearances: number; ordered: number; wins: number },
>({
  ordered,
  wins,
  ...row
}: T) => ({
  ...row,
  visibility: ratio(row.appearances, row.executions),
  win_rate: ratio(wins, ordered),
});

export async function productDetail(
  db: Database,
  scope: CommerceScope,
  holder: string,
  executions: ExecutionScope,
) {
  const page = await productMetrics(db, scope, {
    ...executions,
    source: 'all',
    category: null,
    q: null,
    sort: 'name',
    cursor: null,
    limit: 1,
    holder,
  });
  const [row] = page.items;
  if (!row) commerceMissing('Product not found');
  const owned = row.kind === 'owned';
  const [detail, actions, record, merchantCenter] = await Promise.all([
    sections(db, scope, executions, row.holder_id),
    owned ? targetActions(db, scope, { kind: 'product', id: holder }) : [],
    owned ? catalogRecord(db, scope, holder) : null,
    owned ? merchantCenterPanel(db, scope, holder) : null,
  ]);
  const { description, image_url, prompts, answers, trend, ...lists } = detail;
  return commerceProductDetailSchema.parse({
    window_days: page.window_days,
    executions: page.executions,
    revenue_currency: page.revenue_currency,
    product: {
      ...row,
      description: description ?? '',
      image_url: record?.image_url || image_url,
      catalog: record,
    },
    merchant_center: merchantCenter,
    ...lists,
    prompts: prompts.map(rated),
    trend: trend.map(rated),
    answers: answers.map(({ rank, completed_at, ...answer }) => ({
      ...answer,
      completed_at: wireUtc(completed_at),
      rank,
      outcome: outcome(rank),
    })),
    actions,
  });
}
