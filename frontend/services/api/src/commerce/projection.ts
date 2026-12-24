import { sql, type Selectable, type Updateable } from 'kysely';
import { z } from 'zod';
import { commerceCategoryRoleSchema } from '@citeladder/contracts/commerce-suite';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { jsonObject, record, strings } from '../db/json.ts';
import { enqueueTask } from '../queue/enqueue.ts';
import type { CommerceProducts } from '../generated/db-schema.ts';
import { canonicalUrl } from '../site-health/url-identity.ts';
import { failedAs } from '../site-health/task-outcome.ts';
import { TerminalExecutorError, type Executor } from '../queue/executor.ts';
import {
  addMembership,
  appendObservation,
  categoryByName,
  editedField,
  lockCatalog,
  lockedSource,
  newProduct,
  setCategoryParent,
} from './catalog-store.ts';
import { pathLocale } from '../site-health/internal-link-locale.ts';
import { catalogReconciliation, pagePrices, type CrawlPages } from './projection-reconcile.ts';
import type { CommerceScope } from './reads.ts';
import { catalogChanged } from './catalog-revisions.ts';
import {
  breadcrumbParent,
  categoryKey,
  categoryTitle,
  excludedPage,
  pageIdentity,
  PRODUCT_FIELDS,
  productAlias,
  productPages,
  productCategories,
  productFacts,
  sellsCatalog,
  shelfLinks,
} from './projection-facts.ts';
import { catalogFactsSchema, type CatalogFacts } from '../site-health/analysis/catalog-facts.ts';
import { fitsIndexKey } from '../db/index-key.ts';

const NIL = '00000000-0000-0000-0000-000000000000';
const BATCH = policy.commerce.projection.batch_size;
const FACT_KEYS = Object.keys(catalogFactsSchema.shape);
const factsOf = (column: 'f.normalized_facts') =>
  sql<unknown>`(select jsonb_object_agg(e.key, e.value) from jsonb_each(${sql.ref(column)}) e
    where e.key = any(${FACT_KEYS}::text[]))`;

type Source = Awaited<ReturnType<typeof sourcePages>>[number];

async function crawlOf(db: Database, scope: CommerceScope, crawlId: string) {
  const crawl = await db
    .selectFrom('site_crawls')
    .select(['status', 'inventory_complete', 'sample_mode'])
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('id', '=', crawlId)
    .executeTakeFirst();
  if (!crawl)
    throw new TerminalExecutorError(
      'commerce_source_missing',
      'Source Site Health crawl not found',
    );
  return crawl.status === 'completed' && crawl.inventory_complete && !crawl.sample_mode;
}

async function removedPages(db: Database, scope: CommerceScope, crawlId: string) {
  const rows = await db
    .selectFrom('site_crawl_tasks as t')
    .innerJoin('site_urls as u', 'u.id', 't.site_url_id')
    .select('u.normalized_url')
    .where('t.workspace_id', '=', scope.workspaceId)
    .where('t.crawl_id', '=', crawlId)
    .where('t.task_kind', '=', 'analyze')
    .where('t.status', '=', 'failed')
    .where(failedAs('t', ['gone']))
    .where('u.workspace_id', '=', scope.workspaceId)
    .where('u.project_id', '=', scope.projectId)
    .execute();
  return new Set(rows.map((row) => canonicalUrl(row.normalized_url) ?? row.normalized_url));
}

type Shelf = { id: string; links: string[] };
type CrawlScope = CommerceScope & CrawlPages & { shelves: Shelf[] };

function sourcePages(db: Database, crawl: CrawlScope, after: string) {
  const { crawlId, ...scope } = crawl;
  return db
    .selectFrom('site_page_analyses as a')
    .innerJoin('site_fetch_artifacts as f', (join) =>
      join.onRef('f.id', '=', 'a.artifact_id').onRef('f.crawl_id', '=', 'a.crawl_id'),
    )
    .innerJoin('site_urls as u', 'u.id', 'a.site_url_id')
    .select([
      'a.id',
      'a.page_kind',
      'a.classifier_version',
      'f.id as artifact_id',
      factsOf('f.normalized_facts').as('facts'),
      'f.extractor_version',
      'f.final_url',
      'f.requested_url',
      'f.status_code',
      'u.normalized_url',
      'u.latest_title',
    ])
    .where('a.workspace_id', '=', scope.workspaceId)
    .where('a.project_id', '=', scope.projectId)
    .where('a.crawl_id', '=', crawlId)
    .where('a.is_current', '=', true)
    .where('a.page_kind', 'in', ['product', 'category'])
    .where('a.id', '>', after)
    .where('f.workspace_id', '=', scope.workspaceId)
    .where('f.crawl_id', '=', crawlId)
    .where('u.workspace_id', '=', scope.workspaceId)
    .where('u.project_id', '=', scope.projectId)
    .orderBy('a.id')
    .limit(BATCH)
    .execute();
}

async function projectCategory(
  db: Database,
  run: Run,
  source: Source,
  facts: CatalogFacts,
  url: string,
) {
  const scope = { workspaceId: run.workspaceId, projectId: run.projectId };
  const name = categoryTitle(facts, source.latest_title);
  if (!name) return;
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
  run.shelves.push({
    id: category.id,
    links: shelfLinks(facts, source.final_url || source.requested_url),
  });
}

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
      lockedSource(provenance) ||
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

type ProductIndex = { urls: Map<string, string>; groups: Map<string, string> };

async function productIndex(db: Database, scope: CommerceScope): Promise<ProductIndex> {
  const rows = await db
    .selectFrom('commerce_products')
    .select([
      'id',
      'canonical_url',
      sql<unknown>`jsonb_path_query_array(variants, '$[*].url')`.as('urls'),
      sql<unknown>`jsonb_path_query_array(variants, '$[*].group_id')`.as('groups'),
    ])
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .orderBy('id')
    .execute();
  const index: ProductIndex = { urls: new Map(), groups: new Map() };
  for (const row of rows) {
    for (const url of [row.canonical_url, ...strings(row.urls)])
      if (!index.urls.has(url)) index.urls.set(url, row.id);
    for (const group of strings(row.groups))
      if (group && !index.groups.has(group)) index.groups.set(group, row.id);
  }
  return index;
}

type PageKey = { url: string; name: string; brand: string; currency: string; group: string };

const crawlNamed = (product: Selectable<CommerceProducts>) => {
  const sources = jsonObject(product.field_sources, 'commerce_products.field_sources');
  return !lockedSource(sources.name) && !lockedSource(sources.lifecycle_state);
};

const sameCurrency = (product: { currency: string }, page: PageKey) =>
  !product.currency || !page.currency || product.currency === page.currency;

const fitsListed = (product: Selectable<CommerceProducts>, page: PageKey) =>
  product.canonical_url === page.url ||
  (product.name.toLowerCase() === page.name.toLowerCase() && sameCurrency(product, page));

async function pageProduct(db: Database, run: Run, page: PageKey) {
  const scoped = db
    .selectFrom('commerce_products')
    .selectAll()
    .where('workspace_id', '=', run.workspaceId)
    .where('project_id', '=', run.projectId)
    .orderBy('id')
    .limit(1);
  const byId = (id: string | undefined) =>
    id ? scoped.where('id', '=', id).executeTakeFirst() : Promise.resolve(undefined);
  const listed = await byId(run.index.urls.get(page.url));
  if (listed && !crawlNamed(listed)) return listed;
  const grouped = await byId(page.group ? run.index.groups.get(page.group) : undefined);
  if (grouped && sameCurrency(grouped, page)) return grouped;
  if (!page.name) return listed;
  const named = await scoped
    .where(sql<string>`lower(name)`, '=', page.name.toLowerCase())
    .where(sql<string>`lower(brand)`, '=', page.brand.toLowerCase())
    .where('lifecycle_state', '=', 'active')
    .where((eb) => (page.currency ? eb('currency', 'in', [page.currency, '']) : eb.lit(true)))
    .clearOrderBy()
    .orderBy(sql`currency = ${page.currency}`, 'desc')
    .orderBy('id')
    .executeTakeFirst();
  return named ?? (listed && fitsListed(listed, page) ? listed : undefined);
}

async function claimPage(
  db: Database,
  run: Run,
  page: { url: string; productId: string; group: string },
) {
  const { url, productId: id, group } = page;
  const previous = run.index.urls.get(url);
  run.index.urls.set(url, id);
  if (group && !run.index.groups.has(group)) run.index.groups.set(group, id);
  if (!previous || previous === id) return;
  await db
    .updateTable('commerce_products')
    .set({
      variants: sql`coalesce((select jsonb_agg(v) from jsonb_array_elements(variants) v
        where v->>'url' <> ${url}), '[]'::jsonb)`,
      updated_at: new Date(),
    })
    .where('id', '=', previous)
    .where('workspace_id', '=', run.workspaceId)
    .where('project_id', '=', run.projectId)
    .execute();
}

function pageOf(
  product: Selectable<CommerceProducts>,
  projection: ReturnType<typeof productFacts>,
) {
  if (product.canonical_url === projection.values.canonical_url) return projection;
  const canonicalOnly = {
    canonical_url: '',
    sku: '',
    gtin: '',
    mpn: '',
    name: '',
    description: '',
    image_url: '',
    image_count: null,
  };
  return { ...projection, values: { ...projection.values, ...canonicalOnly } };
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
  return {
    ...scalars,
    ...(page.priceLocked || pages === undefined ? {} : pagePrices(pages)),
    ...(pages === undefined ? {} : { variants: JSON.stringify(pages) }),
    ...(attributes === undefined ? {} : { attributes: JSON.stringify(attributes) }),
  };
}

type Run = CommerceScope & {
  brand: string;
  locale: string | null;
  index: ProductIndex;
  shelves: Shelf[];
  pages: CrawlPages;
};

function restored(product: Selectable<CommerceProducts>, sources: Record<string, unknown>) {
  if (
    product.lifecycle_state !== 'archived' ||
    record(sources.lifecycle_state).kind !== 'site_health'
  )
    return {};
  delete sources.lifecycle_state;
  return { lifecycle_state: 'active' };
}

type ProductPage = {
  source: Source;
  facts: CatalogFacts;
  url: string;
  projection: ReturnType<typeof productFacts>;
};

async function projectProduct(db: Database, run: Run, page: ProductPage) {
  const scope = { workspaceId: run.workspaceId, projectId: run.projectId };
  const { source, facts, url, projection } = page;
  const group = projection.values.variants[0]?.group_id ?? '';
  const product =
    (await pageProduct(db, run, { ...projection.values, url, group })) ??
    (await newProduct(db, scope, url));
  await claimPage(db, run, { url, productId: product.id, group });
  const sources = jsonObject(product.field_sources, 'commerce_products.field_sources');
  const update: Updateable<CommerceProducts> = {
    ...pageUpdate(product, crawledValues(pageOf(product, projection), sources, source), {
      url,
      priceLocked: lockedSource(sources.price),
    }),
    ...restored(product, sources),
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
  if (editedField(sources, 'categories')) return;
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
    .select([
      'u.normalized_url',
      'f.final_url',
      sql<string | null>`f.normalized_facts->>'canonical_url'`.as('canonical_url'),
    ])
    .where('u.workspace_id', '=', scope.workspaceId)
    .where('u.project_id', '=', scope.projectId)
    .where(sql<boolean>`u.normalized_url = any(${urls}::text[])`)
    .where('t.workspace_id', '=', scope.workspaceId)
    .where('t.crawl_id', '=', crawlId)
    .where('f.workspace_id', '=', scope.workspaceId)
    .where('f.crawl_id', '=', crawlId)
    .where('f.fetch_purpose', '=', 'analyze')
    .where('f.normalized_facts', 'is not', null)
    .execute();
  const identities = new Map<string, string[]>();
  for (const row of rows) {
    const identity = pageIdentity(
      { canonical_url: row.canonical_url ?? '' },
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

async function linkShelves(db: Database, crawl: CrawlScope) {
  const { crawlId, shelves, ...scope } = crawl;
  const urls = [...new Set(shelves.flatMap((shelf) => shelf.links))];
  if (!urls.length) return;
  const identities = await declaredIdentities(db, scope, crawlId, urls);
  const products = await db
    .selectFrom('commerce_products')
    .select([
      'id',
      'canonical_url',
      sql<unknown>`jsonb_path_query_array(variants, '$[*].url')`.as('urls'),
    ])
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where(sql<boolean>`coalesce(field_sources->'categories'->>'kind', '') <> 'edit'`)
    .execute();
  const productsByUrl = new Map(
    products.flatMap((row) =>
      [row.canonical_url, ...strings(row.urls)].map((url) => [canonicalUrl(url) ?? '', row.id]),
    ),
  );
  for (const shelf of shelves)
    for (const productId of listedProducts(shelf.links, identities, productsByUrl))
      await addMembership(db, scope, productId, shelf.id, null); // NOSONAR
}

const servedOk = ({ status_code: status }: Source) =>
  status === null || (status >= 200 && status < 300);
const transient = ({ status_code: status }: Source) =>
  status !== null && (status >= 500 || status === 429);

type PageRole = 'product' | 'held' | 'listing' | 'excluded';

function pageRole(run: Run, page: ProductPage): PageRole {
  const { source, facts, url, projection } = page;
  const excluded = excludedPage(facts, url, projection.values);
  const foreign = run.locale !== null && pathLocale(url) !== run.locale;
  if (!foreign && transient(source)) return 'held';
  if (excluded === 'hidden' || foreign || !servedOk(source)) return 'excluded';
  if (excluded === 'collection' || !projection.identified)
    return facts.commerce.product_cards.length ? 'listing' : 'excluded';
  return 'product';
}

function recordRole(pages: CrawlPages, page: { url: string; role: PageRole; listed: boolean }) {
  if (page.role === 'product' || page.role === 'held') pages.kept.add(page.url);
  else if (!page.listed) pages.excluded.add(page.url);
}

async function projectPage(db: Database, run: Run, page: { source: Source; observed: boolean }) {
  const { source, observed } = page;
  const parsed = catalogFactsSchema.safeParse(source.facts);
  if (!parsed.success) return;
  const facts = parsed.data;
  const url = pageIdentity(facts, source.final_url || source.normalized_url);
  if (!url || !fitsIndexKey(url)) return;
  const projection = productFacts(facts, url, run.brand);
  const role: PageRole =
    source.page_kind === 'category' ? 'listing' : pageRole(run, { source, facts, url, projection });
  recordRole(run.pages, { url, role, listed: source.page_kind === 'category' });
  if (observed || role === 'excluded' || role === 'held') return;
  if (role === 'listing') await projectCategory(db, run, source, facts, url);
  else await projectProduct(db, run, { source, facts, url, projection });
}

async function observedSources(db: Database, scope: CommerceScope, sources: Source[]) {
  if (!sources.length) return new Set<string>();
  const rows = await db
    .selectFrom('commerce_product_observations')
    .select('source_analysis_id')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where(
      'source_analysis_id',
      'in',
      sources.map((source) => source.id),
    )
    .where('projector_version', '=', policy.commerce.projector_version)
    .execute();
  return new Set(rows.map((row) => row.source_analysis_id));
}

function siteLocale(siteUrl: string) {
  const href = /^https?:\/\//iu.test(siteUrl) ? siteUrl : `https://${siteUrl}`;
  const locale = URL.canParse(href) ? pathLocale(href) : '';
  return locale || null;
}

function projectPages(db: Database, crawl: CrawlScope, sources: Source[]) {
  const scope = { workspaceId: crawl.workspaceId, projectId: crawl.projectId };
  return db.transaction().execute(async (trx) => {
    await lockCatalog(trx, scope);
    const observed = await observedSources(trx, scope, sources);
    const project = await trx
      .selectFrom('projects')
      .select(['brand_name', 'website_url'])
      .where('workspace_id', '=', scope.workspaceId)
      .where('id', '=', scope.projectId)
      .executeTakeFirst();
    const run: Run = {
      ...scope,
      brand: project?.brand_name ?? '',
      locale: siteLocale(project?.website_url ?? ''),
      index: await productIndex(trx, scope),
      shelves: crawl.shelves,
      pages: crawl,
    };
    for (const source of sources)
      await projectPage(trx, run, { source, observed: observed.has(source.id) }); // NOSONAR
  });
}

async function projectBatch(db: Database, crawl: CrawlScope, after: string) {
  const sources = await sourcePages(db, crawl, after);
  const step = policy.commerce.projection.pages_per_lock;
  for (let start = 0; start < sources.length; start += step)
    await projectPages(db, crawl, sources.slice(start, start + step)); // NOSONAR
  return sources.at(-1)?.id ?? null;
}

export const projectCatalog: Executor = async (task, { db, checkCancelled }) => {
  const payload = jsonObject(task.payload, 'analytics_tasks.payload');
  const crawlId = z.uuid().parse(payload.crawl_id).toLowerCase();
  const scope = { workspaceId: task.workspace_id, projectId: z.uuid().parse(task.project_id) };
  const complete = await crawlOf(db, scope, crawlId);
  const crawl: CrawlScope = {
    ...scope,
    crawlId,
    complete,
    kept: new Set(),
    excluded: await removedPages(db, scope, crawlId),
    shelves: [],
  };
  let after: string | null = NIL;
  while (after !== null) {
    await checkCancelled('catalog projection'); // NOSONAR
    after = await projectBatch(db, crawl, after); // NOSONAR
  }
  await checkCancelled('catalog shelves');
  await db.transaction().execute(async (trx) => {
    await lockCatalog(trx, scope);
    for (const { id, update } of await catalogReconciliation(trx, scope, crawl))
      await trx // NOSONAR
        .updateTable('commerce_products')
        .set({ ...update, updated_at: new Date() })
        .where('id', '=', id)
        .where('workspace_id', '=', scope.workspaceId)
        .where('project_id', '=', scope.projectId)
        .execute();
    await linkShelves(trx, crawl);
    await catalogChanged(trx, scope, { kind: 'projection', id: crawlId });
  });
};

export async function enqueueCatalogProjection(
  db: Database,
  scope: CommerceScope,
  crawlId: string,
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
    payload: { crawl_id: crawlId },
    keyParts: [],
    idempotencyKey: `commerce:project:${crawlId}:${policy.commerce.projector_version}`,
  });
}
