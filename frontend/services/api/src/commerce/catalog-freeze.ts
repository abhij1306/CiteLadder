import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'kysely';

import { policy } from '../config.ts';
import { patientXactLock } from '../db/advisory-lock.ts';
import type { Database } from '../db/database.ts';
import { ApiError } from '../errors.ts';
import { getLogger } from '../logging.ts';
import { ChunkedProducts, storeProducts } from './frozen-products.ts';
import type { CommerceScope } from './reads.ts';
import { revisionCompetitorsSchema, revisionProductSchema } from './shelf-parsing.ts';

type CatalogRow = {
  id: string;
  canonical_url: string;
  name: string;
  brand: string;
  sku: string | null;
  gtin: string | null;
  mpn: string | null;
  attributes: unknown;
  page_urls: string[];
  category_ids: string[];
  wanted: boolean;
  price: string | null;
  currency: string;
  field_sources: unknown;
};
export type ShelfTarget = {
  kind: 'product' | 'category';
  id: string;
  category: { id: string; name: string } | null;
};
type Shelf = ShelfTarget & {
  products: ChunkedProducts;
  bytes: number;
  state: 'open' | 'too_large';
};
type Competitor = {
  id: string;
  canonical_url: string;
  product_name: string;
  brand_name: string;
  target_kind: string | null;
  target_id: string | null;
};
export type CatalogRevision = { id: string; revision_number: number };

const CURSOR = sql.raw('commerce_freeze');
const PAGE_URLS = `$[*] ? (
  @.title.type() == "string" && @.sku.type() == "string" && @.gtin.type() == "string" &&
  (@.price.type() == "number" || @.price == null) && @.url.type() == "string" && @.url != "" &&
  !exists(@.price_max ? (@ != null && @.type() != "number")) &&
  !exists(@.list_price ? (@ != null && @.type() != "number")) &&
  !exists(@.group_id ? (@.type() != "string")) &&
  !exists(@.image_url ? (@.type() != "string"))
).url`;

const unavailable = (message: string) => new ApiError(400, message);
const megabytes = (bytes: number) => `${String(Math.round(bytes / 1_000_000))} MB`;
const evidenceText = (row: CatalogRow) =>
  JSON.stringify({
    id: row.id,
    canonical_url: row.canonical_url,
    name: row.name,
    brand: row.brand,
    sku: row.sku,
    gtin: row.gtin,
    mpn: row.mpn,
    page_urls: row.page_urls,
    price: row.price === null ? null : Number(row.price),
    currency: row.currency,
    attributes: row.attributes,
    field_sources: row.field_sources,
  });

export class FrozenShelves {
  private readonly shelves: Map<string, Shelf>;
  private readonly refuses: boolean;
  private competitors: readonly Competitor[] = [];
  private bytes = 0;

  constructor(targets: readonly ShelfTarget[], { refuses }: Readonly<{ refuses: boolean }>) {
    this.shelves = new Map(
      targets.map((target) => [
        target.id,
        { ...target, products: new ChunkedProducts(), bytes: 0, state: 'open' },
      ]),
    );
    this.refuses = refuses;
  }

  ids(kind: ShelfTarget['kind']): string[] {
    return [...this.shelves.values()].filter((shelf) => shelf.kind === kind).map(({ id }) => id);
  }

  add(row: CatalogRow) {
    if (!row.wanted) return;
    const text = evidenceText(row);
    const bytes = Buffer.byteLength(text);
    for (const id of [row.id, ...row.category_ids]) {
      const shelf = this.shelves.get(id);
      if (shelf?.state !== 'open') continue;
      shelf.products.add({ id: row.id, text });
      shelf.bytes += bytes;
      this.bytes += bytes;
    }
    while (this.bytes > policy.commerce.frozen_targets_max_bytes) this.leaveOutLargest();
  }

  private leaveOutLargest() {
    const [largest] = [...this.shelves.values()].sort((a, b) => b.bytes - a.bytes);
    if (!largest) return;
    if (this.refuses) {
      const products = [...this.shelves.values()].reduce((sum, row) => sum + row.products.count, 0);
      const most = policy.commerce.frozen_targets_max_bytes;
      throw unavailable(
        `The selected categories hold more product data than one run can keep: ${megabytes(most)}, which is about ${(products - 1).toLocaleString('en-US')} of these products. Select smaller categories, or split them over several runs`,
      );
    }
    this.bytes -= largest.bytes;
    Object.assign(largest, {
      products: new ChunkedProducts(),
      bytes: 0,
      state: 'too_large',
    });
  }

  finish(competitors: readonly Competitor[]) {
    this.competitors = competitors;
    for (const shelf of this.shelves.values()) shelf.products.close();
  }

  has(id: string): boolean {
    return (this.shelves.get(id)?.products.count ?? 0) > 0;
  }

  async frozen(db: Database, scope: CommerceScope) {
    const targets = [];
    for (const { kind, id, category, products } of this.shelves.values()) {
      if (!products.count) continue;
      const chunks = await storeProducts(db, scope, products); // NOSONAR
      const competitors = this.competitors
        .filter(
          (row) => row.target_kind === null || (row.target_kind === kind && row.target_id === id),
        )
        .map(({ target_kind: _kind, target_id: _target, ...row }) => row);
      targets.push({
        kind,
        id,
        category,
        approved_competitors: competitors,
        product_chunks: chunks,
      });
    }
    return targets;
  }
}

class CatalogIdentity {
  private readonly hash = createHash('sha256');
  private readonly products = new ChunkedProducts();
  private bytes = 0;
  private empty = true;
  tooLarge = false;

  private write(text: string) {
    if (this.tooLarge) return;
    this.hash.update(text);
    this.bytes += Buffer.byteLength(text);
    this.tooLarge = this.bytes > policy.commerce.frozen_identity_max_bytes;
  }

  add(row: CatalogRow) {
    const product = JSON.stringify(revisionProductSchema.parse(row));
    this.write(`${this.empty ? '{"products":[' : ','}${product}`);
    this.empty = false;
    if (!this.tooLarge) this.products.add({ id: row.id, text: product });
  }

  finish(competitors: readonly Competitor[]) {
    const approved = revisionCompetitorsSchema.parse(competitors);
    const text = JSON.stringify(approved);
    this.write(`${this.empty ? '{"products":[' : ''}],"approved_competitors":${text}}`);
    this.products.close();
    if (this.tooLarge || (this.empty && !competitors.length)) return null;
    return { hash: this.hash.digest('hex'), approved, products: this.products };
  }
}

async function* activeProducts(
  db: Database,
  scope: CommerceScope,
  shelves: FrozenShelves,
): AsyncGenerator<CatalogRow[]> {
  const products = sql`${shelves.ids('product')}::uuid[]`;
  const categories = sql`${shelves.ids('category')}::uuid[]`;
  const joined = (product: string) => sql`(
    SELECT held.category_id FROM (
      -- By product alone: before the table is analysed, the project looks as narrow as the
      -- product, and every product would read the whole project.
      SELECT * FROM commerce_product_categories m
      WHERE m.product_id = ${sql.ref(product)} OFFSET 0) held
    WHERE held.workspace_id = ${scope.workspaceId} AND held.project_id = ${scope.projectId})`;
  await sql`SELECT set_config('cursor_tuple_fraction', '1', true), set_config('jit', 'off', true)`.execute(
    db,
  );
  await sql`
    DECLARE ${CURSOR} NO SCROLL CURSOR FOR
    WITH active AS MATERIALIZED (
      SELECT p.id, p.id = ANY(${products}) OR EXISTS (
        SELECT FROM ${joined('p.id')} m WHERE m.category_id = ANY(${categories})) AS wanted
      FROM commerce_products p
      WHERE p.workspace_id = ${scope.workspaceId} AND p.project_id = ${scope.projectId}
        AND p.lifecycle_state = 'active'
      ORDER BY p.id)
    SELECT held.* FROM active CROSS JOIN LATERAL (
      SELECT p.id, p.canonical_url, p.name, p.brand, p.sku, p.gtin, p.mpn, p.attributes,
        CASE WHEN jsonb_typeof(p.variants) = 'array'
          THEN jsonb_path_query_array(p.variants, ${PAGE_URLS}::jsonpath) ELSE '[]' END AS page_urls,
        ARRAY(SELECT m.category_id::text FROM ${joined('p.id')} m ORDER BY m.category_id)
          AS category_ids,
        active.wanted, p.price, p.currency,
        CASE WHEN active.wanted THEN p.field_sources END AS field_sources
      FROM commerce_products p WHERE p.id = active.id OFFSET 0) held`.execute(db);
  const batch = sql.raw(String(policy.commerce.freeze_rows));
  for (;;) {
    const { rows } = await sql<CatalogRow>`FETCH ${batch} FROM ${CURSOR}`.execute(db); // NOSONAR
    if (!rows.length) break;
    yield rows;
  }
  await sql`CLOSE ${CURSOR}`.execute(db);
}

const approvedCompetitors = (db: Database, scope: CommerceScope): Promise<Competitor[]> =>
  db
    .selectFrom('commerce_competitor_candidates')
    .select(['id', 'canonical_url', 'product_name', 'brand_name', 'target_kind', 'target_id'])
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('state', '=', 'approved')
    .orderBy('id')
    .execute();

async function revisionOf(
  db: Database,
  scope: CommerceScope,
  identity: NonNullable<ReturnType<CatalogIdentity['finish']>>,
): Promise<CatalogRevision> {
  const latest = await db
    .selectFrom('commerce_catalog_revisions')
    .select(['id', 'revision_number', 'identity_hash'])
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .orderBy('revision_number', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (latest?.identity_hash === identity.hash)
    return { id: latest.id, revision_number: latest.revision_number };
  const chunks = await storeProducts(db, scope, identity.products);
  const revision = { id: randomUUID(), revision_number: (latest?.revision_number ?? 0) + 1 };
  await db
    .insertInto('commerce_catalog_revisions')
    .values({
      ...revision,
      workspace_id: scope.workspaceId,
      project_id: scope.projectId,
      identity_snapshot: JSON.stringify({
        product_chunks: chunks,
        approved_competitors: identity.approved,
      }),
      identity_hash: identity.hash,
      source_kind: 'audit',
      source_id: null,
      created_at: new Date(),
    })
    .execute();
  return revision;
}

function refuseCatalog({ refuses }: { refuses: boolean }, scope: CommerceScope) {
  if (refuses)
    throw unavailable(
      'This catalog has too many products and category links to measure. Archive products, or take products out of categories that are not product groups',
    );
  getLogger('commerce').warning('catalog_too_large_to_freeze', { project_id: scope.projectId });
  return 'too_large' as const;
}

export async function freezeCatalog(
  db: Database,
  scope: CommerceScope,
  {
    shelves = new FrozenShelves([], { refuses: false }),
    refuses = false,
  }: { shelves?: FrozenShelves; refuses?: boolean } = {},
): Promise<CatalogRevision | 'too_large' | null> {
  await patientXactLock(db, `commerce_catalog_revision:${scope.workspaceId}:${scope.projectId}`);
  const identity = new CatalogIdentity();
  for await (const rows of activeProducts(db, scope, shelves)) {
    for (const row of rows) {
      identity.add(row);
      shelves.add(row);
    }
  }
  const competitors = await approvedCompetitors(db, scope);
  shelves.finish(competitors);
  const frozen = identity.finish(competitors);
  if (identity.tooLarge) return refuseCatalog({ refuses }, scope);
  return frozen && revisionOf(db, scope, frozen);
}
