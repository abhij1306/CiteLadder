import {
  buyerPromptSchema,
  commerceCatalogSchema,
  commerceProjectionSchema,
  competitorCandidateSchema,
  competitorDiscoveryTaskSchema,
} from '@citeladder/contracts/commerce-suite';

import { sql } from 'kysely';
import { z } from 'zod';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { jsonObject } from '../db/json.ts';
import { persistedStatuses, statusView } from '../opportunities/action-status.ts';
import { catalogApplicability, UNCATEGORIZED_KEY } from './projection-facts.ts';
import { ApiError } from '../errors.ts';

export type CommerceScope = { workspaceId: string; projectId: string };

export function commerceMissing(message: string): never {
  throw new ApiError(404, message, { code: 'commerce_not_found' });
}

const catalogRowSchema = z.object({
  product_total: z.number().int(),
  archived_total: z.number().int(),
  products: z.array(
    z.object({
      id: z.uuid(),
      canonical_url: z.string(),
      name: z.string(),
      brand: z.string(),
      category_ids: z.array(z.uuid()),
    }),
  ),
  category_counts: z.array(z.object({ category_id: z.uuid(), products: z.number().int() })),
});

async function catalogRow(db: Database, scope: CommerceScope, products: number) {
  const { rows } = await sql<unknown>`
    -- The products and their categories are each read once and every part of the page derives
    -- from that: separate statements scanned the whole catalog side by side.
    with owned as materialized (
      select p.id, p.canonical_url, p.name, p.brand, p.lifecycle_state from commerce_products p
      where p.workspace_id = ${scope.workspaceId} and p.project_id = ${scope.projectId}
    ), listed as materialized (
      select id, canonical_url, name, brand,
        row_number() over (order by name, canonical_url, id) as place
      from owned where lifecycle_state = 'active'
      order by name, canonical_url, id limit ${products}
    ), membership as materialized (
      select m.product_id, m.category_id from commerce_product_categories m
      where m.workspace_id = ${scope.workspaceId} and m.project_id = ${scope.projectId}
    ), linked as materialized (
      -- "is true" keeps each list a hashed lookup: right after a first import the statistics
      -- count its rows as one, and a join would read a list again for every row.
      select m.product_id, array_agg(m.category_id order by m.category_id) as ids
      from membership m
      where (m.product_id in (select id from listed)) is true and (m.category_id in (
          select c.id from commerce_categories c where c.workspace_id = ${scope.workspaceId}
            and c.project_id = ${scope.projectId} and c.normalized_name <> ${UNCATEGORIZED_KEY}
        )) is true
      group by m.product_id
    ), counted as (
      select listed.*, coalesce(linked.ids, '{}') as category_ids,
        sum(coalesce(cardinality(linked.ids), 0)) over (order by place) as links
      -- Every linked product is listed; a full join never reads the links once per product.
      from listed full join linked on linked.product_id = listed.id
    )
    select
      (select count(*)::int from owned where lifecycle_state = 'active') as product_total,
      (select count(*)::int from owned where lifecycle_state = 'archived') as archived_total,
      (select coalesce(jsonb_agg(jsonb_build_object('id', id, 'canonical_url', canonical_url,
        'name', name, 'brand', brand, 'category_ids', category_ids) order by place), '[]')
        from counted where links <= ${policy.commerce.catalog_link_limit}) as products,
      (select coalesce(jsonb_agg(to_jsonb(g)), '[]') from (
        select category_id, count(*)::int as products from membership
        where (product_id in (select id from owned where lifecycle_state = 'active')) is true
        group by category_id) g) as category_counts`.execute(db);
  return catalogRowSchema.parse(rows[0]);
}

async function catalogWith(db: Database, scope: CommerceScope, products: number) {
  const [stored, categories, projection] = await Promise.all([
    catalogRow(db, scope, products),
    db
      .selectFrom('commerce_categories')
      .select(['id', 'name', 'parent_category_id'])
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .where('normalized_name', '!=', UNCATEGORIZED_KEY)
      .execute(),
    catalogProjection(db, scope),
  ]);
  const shown = new Set(categories.map((row) => row.id));
  const counts = new Map(stored.category_counts.map((row) => [row.category_id, row.products]));
  return {
    products: stored.products,
    product_total: stored.product_total,
    archived_total: stored.archived_total,
    categories: categories
      .map(({ parent_category_id: parent, ...row }) => ({
        ...row,
        parent_id: parent && shown.has(parent) ? parent : null,
        product_count: counts.get(row.id) ?? 0,
      }))
      .sort(
        (a, b) =>
          b.product_count - a.product_count ||
          a.name.localeCompare(b.name) ||
          a.id.localeCompare(b.id),
      ),
    projection,
  };
}

export const catalogSummary = (db: Database, scope: CommerceScope) => catalogWith(db, scope, 0);

export async function catalog(db: Database, scope: CommerceScope) {
  const read = await catalogWith(db, scope, policy.commerce.catalog_product_limit);
  return commerceCatalogSchema.parse(read);
}

const PROJECTION_TASK = 'commerce_catalog_projection';

export async function catalogProjection(db: Database, scope: CommerceScope) {
  const tasks = db
    .selectFrom('analytics_tasks as t')
    .where('t.workspace_id', '=', scope.workspaceId)
    .where('t.project_id', '=', scope.projectId)
    .where('t.task_kind', '=', PROJECTION_TASK);
  const [profile, inFlight, latest] = await Promise.all([
    db
      .selectFrom('brand_profiles')
      .select('business_context')
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .executeTakeFirst(),
    tasks
      .select(db.fn.countAll<string>().as('count'))
      .where('t.status', 'in', policy.task_queue.active)
      .executeTakeFirstOrThrow(),
    tasks.select('t.status').orderBy('t.created_at', 'desc').limit(1).executeTakeFirst(),
  ]);
  return commerceProjectionSchema.parse({
    applicability: catalogApplicability(profile?.business_context),
    in_flight: Number(inFlight.count),
    failed: latest && ['failed', 'cancelled'].includes(latest.status) ? 1 : 0,
  });
}

const candidateFields = [
  'id',
  'target_kind',
  'target_id',
  'canonical_url',
  'product_name',
  'brand_name',
  'evidence',
  'source_kind',
  'state',
  'decision_at',
] as const;

export async function candidates(db: Database, scope: CommerceScope, id?: string) {
  let query = db
    .selectFrom('commerce_competitor_candidates')
    .select(candidateFields)
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId);
  if (id) query = query.where('id', '=', id);
  return (await query.orderBy('created_at', 'desc').orderBy('id').execute()).map((row) =>
    competitorCandidateSchema.parse({
      ...row,
      evidence: jsonObject(row.evidence, 'commerce_competitor_candidates.evidence'),
      decision_at: row.decision_at?.toISOString() ?? null,
    }),
  );
}

export async function discoveries(db: Database, scope: CommerceScope, ids: string[] | null) {
  const terminal = new Set<string>(policy.task_queue.terminal);
  let query = db
    .selectFrom('analytics_tasks')
    .select(['id', 'payload', 'status', 'error_code'])
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('task_kind', '=', 'commerce_competitor_discovery');
  if (ids !== null) {
    if (!ids.length) return [];
    query = query.where('id', 'in', ids);
  } else query = query.where('status', 'not in', [...terminal]);
  const rows = await query.orderBy('created_at').orderBy('id').execute();
  const byId = new Map(rows.map((row) => [row.id, row]));
  const ordered =
    ids === null
      ? rows
      : [...new Set(ids)].map(
          (id) => byId.get(id) ?? commerceMissing('Competitor discovery task not found'),
        );
  return ordered.map((row) =>
    competitorDiscoveryTaskSchema.parse({
      id: row.id,
      target: jsonObject(row.payload, 'analytics_tasks.payload').target,
      status: row.status,
      error_code: row.error_code,
      terminal: terminal.has(row.status),
    }),
  );
}

export async function buyerPrompts(db: Database, scope: CommerceScope, id?: string) {
  let query = db
    .selectFrom('prompts as p')
    .innerJoin('prompt_sets as ps', 'ps.id', 'p.prompt_set_id')
    .innerJoin('projects as project', 'project.id', 'ps.project_id')
    .innerJoin('commerce_prompt_targets as t', 't.prompt_id', 'p.id')
    .select([
      'p.id',
      'p.prompt_set_id',
      'p.text',
      'p.branded',
      'p.buyer_stage',
      'p.persona',
      'p.enabled',
      't.target_kind',
      't.target_id',
      't.approved_at',
    ])
    .where('project.workspace_id', '=', scope.workspaceId)
    .where('project.id', '=', scope.projectId)
    .where('t.workspace_id', '=', scope.workspaceId)
    .where('t.project_id', '=', scope.projectId);
  if (id) query = query.where('p.id', '=', id);
  return (await query.orderBy('p.created_at').orderBy('p.id').execute()).map(
    ({ target_kind, target_id, approved_at, persona, ...row }) =>
      buyerPromptSchema.parse({
        ...row,
        context: persona,
        target: { kind: target_kind, id: target_id },
        approved_at: approved_at?.toISOString() ?? null,
      }),
  );
}

const SETTLED_ACTION_STATUSES = persistedStatuses(['done', 'dismissed']);

export async function targetActions(
  db: Database,
  scope: CommerceScope,
  target: { kind: 'category' | 'product'; id: string },
) {
  const rows = await db
    .selectFrom('opportunities as o')
    .innerJoin('actions as a', 'a.id', 'o.action_id')
    .select(['a.id', 'a.effective_status as status', 'o.title'])
    .where('o.workspace_id', '=', scope.workspaceId)
    .where('o.project_id', '=', scope.projectId)
    .where('a.workspace_id', '=', scope.workspaceId)
    .where('o.opportunity_type', '=', 'commerce')
    .where('o.target_key', '=', `${target.kind}:${target.id}`)
    .where('o.superseded_at', 'is', null)
    .where('a.effective_status', 'not in', SETTLED_ACTION_STATUSES)
    .orderBy('o.priority_score', 'desc')
    .orderBy('a.id')
    .execute();
  const byAction = new Map<string, (typeof rows)[number]>();
  for (const row of rows) if (!byAction.has(row.id)) byAction.set(row.id, row);
  return [...byAction.values()].map((row) => ({ ...row, status: statusView(row.status).status }));
}
