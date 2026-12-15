import type { Selectable } from 'kysely';
import type { Database } from '../db/database.ts';
import type { CommerceProducts } from '../generated/db-schema.ts';
import { ApiError, notFound } from '../errors.ts';
import { auditPolicy } from '../audits/config.ts';
import type { CommerceScope } from './reads.ts';
import { recordCatalogRevision } from './catalog-revisions.ts';
import { pageUrls } from './projection-facts.ts';

const unavailable = (message: string) => new ApiError(400, message);
function productEvidence(product: Selectable<CommerceProducts>) {
  return {
    id: product.id,
    canonical_url: product.canonical_url,
    name: product.name,
    brand: product.brand,
    sku: product.sku,
    gtin: product.gtin,
    mpn: product.mpn,
    page_urls: pageUrls(product.variants),
    price: product.price === null ? null : Number(product.price),
    currency: product.currency,
    attributes: product.attributes,
    field_sources: product.field_sources,
  };
}

async function archivedProducts(
  db: Database,
  scope: CommerceScope,
  targets: readonly { target_kind: string; target_id: string }[],
) {
  const ids = targets.filter((row) => row.target_kind === 'product').map((row) => row.target_id);
  if (!ids.length) return new Set<string>();
  const rows = await db
    .selectFrom('commerce_products')
    .select('id')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('id', 'in', ids)
    .where('lifecycle_state', '=', 'archived')
    .execute();
  return new Set(rows.map((row) => row.id));
}

export const freezeCommerceContext = (db: Database, scope: CommerceScope, promptIds: string[]) =>
  freezeTargets(db, scope, { promptIds, skipUnusable: false });

type PromptTarget = { target_kind: string; target_id: string };
async function targetShelf(db: Database, scope: CommerceScope, target: PromptTarget) {
  const category =
    target.target_kind === 'category'
      ? await db // NOSONAR
          .selectFrom('commerce_categories')
          .select(['id', 'name'])
          .where('workspace_id', '=', scope.workspaceId)
          .where('project_id', '=', scope.projectId)
          .where('id', '=', target.target_id)
          .executeTakeFirst()
      : null;
  if (target.target_kind === 'category' && !category)
    return { kind: 'unusable', reason: 'Selected Commerce category is unavailable' } as const;
  let products;
  if (target.target_kind === 'product') {
    products = await db // NOSONAR
      .selectFrom('commerce_products')
      .selectAll()
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .where('id', '=', target.target_id)
      .where('lifecycle_state', '=', 'active')
      .execute();
  } else if (target.target_kind === 'category') {
    products = await db // NOSONAR
      .selectFrom('commerce_products as p')
      .innerJoin('commerce_product_categories as m', 'm.product_id', 'p.id')
      .selectAll('p')
      .where('p.workspace_id', '=', scope.workspaceId)
      .where('p.project_id', '=', scope.projectId)
      .where('m.workspace_id', '=', scope.workspaceId)
      .where('m.project_id', '=', scope.projectId)
      .where('m.category_id', '=', target.target_id)
      .where('p.lifecycle_state', '=', 'active')
      .orderBy('p.id')
      .execute();
  } else throw unavailable('Selected Commerce target kind is unsupported');
  if (!products.length)
    return {
      kind: 'unusable',
      reason: 'Selected Commerce target has no active product evidence',
    } as const;
  return { kind: 'usable', category: category ?? null, products } as const;
}

async function freezeTargets(
  db: Database,
  scope: CommerceScope,
  { promptIds, skipUnusable }: { promptIds: string[]; skipUnusable: boolean },
) {
  const project = await db
    .selectFrom('projects')
    .select('id')
    .where('workspace_id', '=', scope.workspaceId)
    .where('id', '=', scope.projectId)
    .executeTakeFirst();
  if (!project) throw notFound('Project');
  const approved = promptIds.length
    ? await db
        .selectFrom('commerce_prompt_targets')
        .selectAll()
        .where('workspace_id', '=', scope.workspaceId)
        .where('project_id', '=', scope.projectId)
        .where('prompt_id', 'in', promptIds)
        .where('approved_at', 'is not', null)
        .orderBy('created_at')
        .orderBy('id')
        .execute()
    : [];
  const archived = await archivedProducts(db, scope, approved);
  const targets = approved.filter((target) => !archived.has(target.target_id));
  const evidence = [];
  const skipped = new Set<string>();
  const distinct = new Map(targets.map((row) => [`${row.target_kind}:${row.target_id}`, row]));
  for (const target of distinct.values()) {
    const shelf = await targetShelf(db, scope, target); // NOSONAR
    if (shelf.kind === 'unusable') {
      if (!skipUnusable) throw unavailable(shelf.reason);
      skipped.add(target.target_id);
      continue;
    }
    const { category, products } = shelf;
    const competitors = await db // NOSONAR
      .selectFrom('commerce_competitor_candidates')
      .select(['id', 'canonical_url', 'product_name', 'brand_name'])
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .where((eb) =>
        eb.or([
          eb.and([
            eb('target_kind', '=', target.target_kind),
            eb('target_id', '=', target.target_id),
          ]),
          eb('target_kind', 'is', null),
        ]),
      )
      .where('state', '=', 'approved')
      .orderBy('id')
      .execute();
    evidence.push({
      kind: target.target_kind,
      id: target.target_id,
      category,
      products: products.map(productEvidence),
      approved_competitors: competitors,
    });
  }
  return {
    targets: evidence,
    prompt_target_ids: targets
      .filter((target) => !skipped.has(target.target_id))
      .map((target) => target.id),
    ...auditPolicy.commerce_versions,
  };
}

export async function freezeCommerce(
  db: Database,
  scope: CommerceScope,
  { measured, promptIds }: { measured: boolean; promptIds: string[] },
) {
  const catalog = await freezeCatalogRevision(db, scope);
  if (!measured && !catalog.commerce_catalog) return catalog;
  const measurement = await freezeTargets(db, scope, { promptIds, skipUnusable: !measured });
  if (!measured && !measurement.prompt_target_ids.length) return catalog;
  return { ...catalog, commerce_measurement: measurement };
}

async function freezeCatalogRevision(db: Database, scope: CommerceScope) {
  const revision = await recordCatalogRevision(db, scope, { kind: 'audit', id: null });
  return revision
    ? {
        commerce_catalog: {
          revision_id: revision.id,
          revision_number: revision.revision_number,
          parser_version: auditPolicy.commerce_versions.parser_version,
          matcher_version: auditPolicy.commerce_versions.matcher_version,
        },
      }
    : {};
}
