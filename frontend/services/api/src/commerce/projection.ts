import { sql, type Selectable, type SqlBool, type Updateable } from 'kysely';
import { z } from 'zod';
import { commerceCategoryRoleSchema } from '@citeladder/contracts/commerce-suite';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { jsonObject, record } from '../db/json.ts';
import { enqueueTask } from '../queue/enqueue.ts';
import type { CommerceProducts } from '../generated/db-schema.ts';
import { canonicalUrl } from '../site-health/url-identity.ts';
import { TerminalExecutorError, type Executor } from '../queue/executor.ts';
import {
  addMembership,
  appendObservation,
  categoryByName,
  editedField,
  lockCatalog,
  newProduct,
  setCategoryParent,
} from './catalog-store.ts';
import type { CommerceScope } from './reads.ts';
import { requestProjectionRevision } from './catalog-revisions.ts';
import {
  breadcrumbParent,
  categoryKey,
  categoryTitle,
  pageIdentity,
  PRODUCT_FIELDS,
  pageUrls,
  productAlias,
  productPages,
  productCategories,
  productFacts,
  readFacts,
  sellsCatalog,
  shelfLinks,
} from './projection-facts.ts';
import type { CatalogFacts } from '../site-health/analysis/catalog-facts.ts';
import { fitsIndexKey } from '../db/index-key.ts';
import { priceSpan } from './catalog-rows.ts';

type Source = Awaited<ReturnType<typeof sourceOf>>;

async function sourceOf(db: Database, scope: CommerceScope, id: string) {
  const source = await db
    .selectFrom('site_page_analyses as a')
    .innerJoin('site_fetch_artifacts as f', (join) =>
      join.onRef('f.id', '=', 'a.artifact_id').onRef('f.crawl_id', '=', 'a.crawl_id'),
    )
    .innerJoin('site_urls as u', 'u.id', 'a.site_url_id')
    .select([
      'a.id',
      'a.page_kind',
      'a.crawl_id',
      'a.classifier_version',
      'f.id as artifact_id',
      'f.normalized_facts',
      'f.extractor_version',
      'f.final_url',
      'f.requested_url',
      'u.normalized_url',
      'u.latest_title',
    ])
    .where('a.workspace_id', '=', scope.workspaceId)
    .where('a.project_id', '=', scope.projectId)
    .where('f.workspace_id', '=', scope.workspaceId)
    .where('u.workspace_id', '=', scope.workspaceId)
    .where('u.project_id', '=', scope.projectId)
    .where('a.id', '=', id)
    .executeTakeFirst();
  if (!source)
    throw new TerminalExecutorError(
      'commerce_source_missing',
      'Source Site Health analysis not found',
    );
  return source;
}

async function projectCategory(
  db: Database,
  scope: CommerceScope,
  source: Source,
  facts: CatalogFacts,
  url: string,
) {
  const name = categoryTitle(facts, source.latest_title);
  if (!name) return null;
  const key = categoryKey(name);
  const scoped = db
    .selectFrom('commerce_categories')
    .selectAll()
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId);
  const existing =
    (await scoped.where('normalized_name', '=', key).executeTakeFirst()) ??
    (await scoped.where('canonical_url', '=', url).orderBy('id').limit(1).executeTakeFirst());
  const category = existing ?? (await categoryByName(db, scope, name));
  const provenance = {
    kind: 'site_health',
    source_id: source.id,
    artifact_id: source.artifact_id,
    version: policy.commerce.projector_version,
  };
  const role = commerceCategoryRoleSchema.safeParse(facts.commerce.category_role);
  await db
    .updateTable('commerce_categories')
    .set({
      name,
      normalized_name: key,
      canonical_url: url,
      role: role.success ? role.data : 'unknown',
      source_analysis_id: source.id,
      projector_version: policy.commerce.projector_version,
      updated_at: new Date(),
      field_sources: JSON.stringify({
        ...jsonObject(category.field_sources, 'commerce_categories.field_sources'),
        name: provenance,
        role: provenance,
      }),
    })
    .where('id', '=', category.id)
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .execute();
  const parent = breadcrumbParent(facts, name);
  if (parent) {
    const parentId = (await categoryByName(db, scope, parent)).id;
    await setCategoryParent(db, scope, { childId: category.id, parentId, replace: false });
  }
  return { shelfId: category.id };
}

type Linkable = { shelfId: string } | { productId: string };

function crawledValues(
  projection: ReturnType<typeof productFacts>,
  sources: Record<string, unknown>,
  source: Source,
) {
  const values: Partial<typeof projection.values> = { ...projection.values };
  for (const field of PRODUCT_FIELDS) {
    const value = projection.values[field];
    const provenance =
      sources[field] === undefined ? {} : jsonObject(sources[field], `field_sources.${field}`);
    if (
      provenance.kind === 'csv' ||
      provenance.kind === 'edit' ||
      value === null ||
      value === '' ||
      (typeof value === 'object' && Object.keys(value).length === 0)
    ) {
      delete values[field];
      continue;
    }
    sources[field] = {
      kind: 'site_health',
      source_id: source.id,
      artifact_id: source.artifact_id,
      version: policy.commerce.projector_version,
      ...(projection.evidencePaths[field]
        ? { evidence_path: projection.evidencePaths[field] }
        : {}),
    };
  }
  return values;
}

async function pageProduct(
  db: Database,
  scope: CommerceScope,
  page: { url: string; name: string; brand: string; currency: string },
) {
  const scoped = db
    .selectFrom('commerce_products')
    .selectAll()
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .orderBy('id')
    .limit(1);
  const listed = await scoped
    .where((eb) =>
      eb.or([
        eb('canonical_url', '=', page.url),
        sql<SqlBool>`variants @> ${JSON.stringify([{ url: page.url }])}::jsonb`,
      ]),
    )
    .executeTakeFirst();
  if (listed || !page.name) return listed;
  const named = scoped
    .where(sql<string>`lower(name)`, '=', page.name.toLowerCase())
    .where(sql<string>`lower(brand)`, '=', page.brand.toLowerCase())
    .where('lifecycle_state', '=', 'active');
  return named.where('currency', '=', page.currency).executeTakeFirst();
}

function pageOf(
  product: Selectable<CommerceProducts>,
  projection: ReturnType<typeof productFacts>,
) {
  if (product.canonical_url === projection.values.canonical_url) return projection;
  const identity = { canonical_url: '', sku: '', gtin: '', mpn: '' };
  return { ...projection, values: { ...projection.values, ...identity } };
}

function pageUpdate(
  product: Selectable<CommerceProducts>,
  values: ReturnType<typeof crawledValues>,
  page: { url: string; priceLocked: boolean },
): Updateable<CommerceProducts> {
  const { variants, attributes, ...scalars } = values;
  const pages = variants && [
    ...productPages(product.variants).filter((stored) => stored.url !== page.url),
    ...variants,
  ];
  const span = priceSpan(pages?.flatMap((row) => (row.price === null ? [] : [row.price])) ?? []);
  return {
    ...scalars,
    ...(page.priceLocked || span.price === undefined
      ? {}
      : { price: span.price, price_max: span.price_max ?? null }),
    ...(pages === undefined ? {} : { variants: JSON.stringify(pages) }),
    ...(attributes === undefined ? {} : { attributes: JSON.stringify(attributes) }),
  };
}

async function projectProduct(
  db: Database,
  scope: CommerceScope,
  source: Source,
  facts: CatalogFacts,
  url: string,
): Promise<Linkable | null> {
  const prior = await db
    .selectFrom('commerce_product_observations')
    .select('id')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('source_analysis_id', '=', source.id)
    .where('projector_version', '=', policy.commerce.projector_version)
    .executeTakeFirst();
  if (prior) return null;
  const project = await db
    .selectFrom('projects')
    .select('brand_name')
    .where('workspace_id', '=', scope.workspaceId)
    .where('id', '=', scope.projectId)
    .executeTakeFirst();
  const projection = productFacts(facts, url, project?.brand_name ?? '');
  if (!projection.identified)
    return facts.commerce.product_cards.length
      ? projectCategory(db, scope, source, facts, url)
      : null;
  const product =
    (await pageProduct(db, scope, { ...projection.values, url })) ??
    (await newProduct(db, scope, url));
  const sources = jsonObject(product.field_sources, 'commerce_products.field_sources');
  const priceLocked = ['csv', 'edit'].includes(String(record(sources.price).kind));
  const update: Updateable<CommerceProducts> = {
    ...pageUpdate(product, crawledValues(pageOf(product, projection), sources, source), {
      url,
      priceLocked,
    }),
    field_sources: JSON.stringify(sources),
    updated_at: new Date(),
  };
  await db
    .updateTable('commerce_products')
    .set(update)
    .where('id', '=', product.id)
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .execute();
  const observation = await appendObservation(db, scope, product.id, {
    source_kind: 'site_health',
    source_analysis_id: source.id,
    source_artifact_id: source.artifact_id,
    observed_fields: JSON.stringify({
      ...projection.values,
      _evidence_paths: projection.evidencePaths,
    }),
    extractor_version: source.extractor_version,
    classifier_version: source.classifier_version,
    projector_version: policy.commerce.projector_version,
  });
  if (editedField(sources, 'categories')) return { productId: product.id };
  const categories = productCategories(facts, url, [source.final_url, source.requested_url]);
  const ids = new Map<string, string>();
  for (const name of categories.names) {
    const category = await categoryByName(db, scope, name.slice(0, 255)); // NOSONAR
    ids.set(categoryKey(name), category.id);
    await addMembership(db, scope, product.id, category.id, observation); // NOSONAR
  }
  for (const [index, name] of categories.path.entries()) {
    const childId = ids.get(categoryKey(name));
    const parentId = index ? ids.get(categoryKey(categories.path[index - 1]!)) : undefined;
    if (childId && parentId)
      await setCategoryParent(db, scope, { childId, parentId, replace: false }); // NOSONAR
  }
  return { productId: product.id };
}

async function declaredIdentities(
  db: Database,
  scope: CommerceScope,
  crawlId: string,
  urls: string[],
) {
  const rows = await db
    .selectFrom('site_urls as u')
    .innerJoin('site_crawl_tasks as t', 't.site_url_id', 'u.id')
    .innerJoin('site_fetch_artifacts as f', (join) =>
      join.onRef('f.task_id', '=', 't.id').onRef('f.crawl_id', '=', 't.crawl_id'),
    )
    .select(['u.normalized_url', 'f.final_url', 'f.normalized_facts'])
    .where('u.workspace_id', '=', scope.workspaceId)
    .where('u.project_id', '=', scope.projectId)
    .where('u.normalized_url', 'in', urls)
    .where('t.workspace_id', '=', scope.workspaceId)
    .where('t.crawl_id', '=', crawlId)
    .where('f.workspace_id', '=', scope.workspaceId)
    .where('f.fetch_purpose', '=', 'discover')
    .execute();
  const identities = new Map<string, string[]>();
  for (const row of rows) {
    if (row.normalized_facts === null) continue;
    const identity = pageIdentity(
      readFacts(row.normalized_facts),
      row.final_url || row.normalized_url,
    );
    if (identity)
      identities.set(row.normalized_url, [...(identities.get(row.normalized_url) ?? []), identity]);
  }
  return identities;
}

function listedProducts(
  links: string[],
  identities: Map<string, string[]>,
  productsByUrl: Map<string, string>,
) {
  const ids = new Set<string>();
  for (const url of links.flatMap((link) => [link, ...(identities.get(link) ?? [])]))
    for (const candidate of [url, productAlias(url)]) {
      const id = candidate ? productsByUrl.get(candidate) : undefined;
      if (id) ids.add(id);
    }
  return ids;
}

async function linkShelves(db: Database, scope: CommerceScope, crawlId: string, from: Linkable) {
  let shelfQuery = db
    .selectFrom('commerce_categories as c')
    .innerJoin('site_page_analyses as a', 'a.id', 'c.source_analysis_id')
    .innerJoin('site_fetch_artifacts as f', (join) =>
      join.onRef('f.id', '=', 'a.artifact_id').onRef('f.crawl_id', '=', 'a.crawl_id'),
    )
    .select(['c.id', 'f.normalized_facts', 'f.final_url', 'f.requested_url'])
    .where('c.workspace_id', '=', scope.workspaceId)
    .where('c.project_id', '=', scope.projectId)
    .where('a.workspace_id', '=', scope.workspaceId)
    .where('a.project_id', '=', scope.projectId)
    .where('f.workspace_id', '=', scope.workspaceId);
  if ('shelfId' in from) shelfQuery = shelfQuery.where('c.id', '=', from.shelfId);
  const shelves = (await shelfQuery.execute()).map((shelf) => ({
    id: shelf.id,
    links: shelfLinks(readFacts(shelf.normalized_facts), shelf.final_url || shelf.requested_url),
  }));
  const urls = [...new Set(shelves.flatMap((shelf) => shelf.links))];
  if (!urls.length) return;
  const identities = await declaredIdentities(db, scope, crawlId, urls);
  let productQuery = db
    .selectFrom('commerce_products')
    .select(['id', 'canonical_url', 'variants'])
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where(sql<boolean>`coalesce(field_sources->'categories'->>'kind', '') <> 'edit'`);
  if ('productId' in from) productQuery = productQuery.where('id', '=', from.productId);
  const productsByUrl = new Map(
    (await productQuery.execute()).flatMap((row) =>
      [row.canonical_url, ...pageUrls(row.variants)].map((url) => [
        canonicalUrl(url) ?? '',
        row.id,
      ]),
    ),
  );
  for (const shelf of shelves)
    for (const productId of listedProducts(shelf.links, identities, productsByUrl))
      await addMembership(db, scope, productId, shelf.id, null); // NOSONAR
}

export const projectCatalog: Executor = async (task, { db, checkCancelled }) => {
  const payload = jsonObject(task.payload, 'analytics_tasks.payload');
  const analysisId = z.uuid().parse(payload.source_analysis_id).toLowerCase();
  const scope = { workspaceId: task.workspace_id, projectId: z.uuid().parse(task.project_id) };
  await checkCancelled('catalog projection');
  await db.transaction().execute(async (trx) => {
    await lockCatalog(trx, scope);
    const source = await sourceOf(trx, scope, analysisId);
    if (source.page_kind !== 'product' && source.page_kind !== 'category') return;
    let facts: CatalogFacts;
    try {
      facts = readFacts(source.normalized_facts);
    } catch {
      throw new TerminalExecutorError('commerce_facts_invalid', 'Catalog source facts are invalid');
    }
    const url = pageIdentity(facts, source.final_url || source.normalized_url);
    if (!url)
      throw new TerminalExecutorError(
        'commerce_source_url_missing',
        'Catalog source has no usable URL',
      );
    if (!fitsIndexKey(url)) return;
    const projected =
      source.page_kind === 'category'
        ? await projectCategory(trx, scope, source, facts, url)
        : await projectProduct(trx, scope, source, facts, url);
    if (!projected) return;
    await linkShelves(trx, scope, source.crawl_id, projected);
    await requestProjectionRevision(trx, scope, source.crawl_id);
  });
};

export async function enqueueCatalogProjection(
  db: Database,
  scope: CommerceScope,
  analysisId: string,
) {
  const profile = await db
    .selectFrom('brand_profiles')
    .select('business_context')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .executeTakeFirst();
  if (!sellsCatalog(profile?.business_context)) return;
  await enqueueTask(db, {
    workspaceId: scope.workspaceId,
    projectId: scope.projectId,
    kind: 'commerce_catalog_projection',
    payload: { source_analysis_id: analysisId },
    keyParts: [],
    idempotencyKey: `commerce:project:${analysisId}:${policy.commerce.projector_version}`,
  });
}
