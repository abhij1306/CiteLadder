import { sql } from 'kysely';

import type { Database } from '../db/database.ts';
import { proposedTree, type CatalogOutline } from './catalog-sources.ts';
import {
  addMemberships,
  appendObservations,
  blankProduct,
  categoriesByName,
  insertProducts,
  linkParents,
  type productObservation,
} from './catalog-store.ts';
import { CategoryForest } from './category-forest.ts';
import type { Product } from './import-products.ts';
import { categoryKey } from './projection-facts.ts';
import type { CommerceScope } from './reads.ts';

type Observation = ReturnType<typeof productObservation>;
type CategoryWrite = {
  productId: string;
  observationId: string;
  added: readonly string[];
  replaces: boolean;
};
type Membership = { kept: ReadonlySet<string> | null; added: Map<string, string> };

function joinedMemberships(
  writes: readonly CategoryWrite[],
  categories: ReadonlyMap<string, string>,
): Map<string, Membership> {
  const joined = new Map<string, Membership>();
  for (const { productId, observationId, added, replaces } of writes) {
    const ids = added.flatMap((name) => categories.get(categoryKey(name)) ?? []);
    const prior = joined.get(productId) ?? { kept: null, added: new Map<string, string>() };
    for (const id of ids) if (!prior.added.has(id)) prior.added.set(id, observationId);
    const wanted = new Set(ids);
    joined.set(
      productId,
      replaces
        ? {
            kept: prior.kept ? new Set(ids.filter((id) => prior.kept?.has(id))) : wanted,
            added: new Map([...prior.added].filter(([id]) => wanted.has(id))),
          }
        : prior,
    );
  }
  return joined;
}

export class ImportWrites {
  private readonly db: Database;
  private readonly scope: CommerceScope;
  private readonly categories = new Map<string, string>();
  private readonly created = new Map<string, Product>();
  private readonly changed = new Map<string, Product>();
  private observations: Observation[] = [];
  private memberships: CategoryWrite[] = [];

  constructor(db: Database, scope: CommerceScope) {
    this.db = db;
    this.scope = scope;
  }

  product(row: Product, isNew: boolean) {
    const pending = isNew || this.created.has(row.id) ? this.created : this.changed;
    pending.set(row.id, row);
  }

  observe(observation: Observation) {
    this.observations.push(observation);
  }

  categorize(write: CategoryWrite) {
    if (write.added.length) this.memberships.push(write);
  }

  async flush() {
    await this.updateProducts([...this.changed.values()]);
    await insertProducts(
      this.db,
      [...this.created.values()].map((row) => ({
        ...blankProduct(this.scope, row.canonical_url),
        ...row,
      })),
    );
    await appendObservations(this.db, this.observations);
    await this.join(this.memberships);
    this.created.clear();
    this.changed.clear();
    this.observations = [];
    this.memberships = [];
  }

  private async updateProducts(rows: readonly Product[]) {
    if (!rows.length) return;
    await sql`
      UPDATE commerce_products p SET
        canonical_url = r.canonical_url, name = r.name, description = r.description,
        brand = r.brand, price = r.price, price_max = r.price_max, currency = r.currency,
        sku = r.sku, gtin = r.gtin, mpn = r.mpn, image_url = r.image_url,
        image_count = r.image_count, variants = coalesce(r.variants, p.variants), field_sources = r.field_sources,
        updated_at = ${new Date()}
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS r(
        id uuid, canonical_url text, name text, description text, brand text, price numeric,
        price_max numeric, currency text, sku text, gtin text, mpn text, image_url text,
        image_count int, variants jsonb, field_sources jsonb)
      WHERE p.id = r.id AND p.workspace_id = ${this.scope.workspaceId}
        AND p.project_id = ${this.scope.projectId}`.execute(this.db);
  }

  private async join(writes: readonly CategoryWrite[]) {
    const names = new Map<string, string>();
    for (const name of writes.flatMap((write) => write.added)) {
      const key = categoryKey(name);
      if (!this.categories.has(key) && !names.has(key)) names.set(key, name);
    }
    for (const [key, id] of await categoriesByName(this.db, this.scope, names))
      this.categories.set(key, id);
    const joined = joinedMemberships(writes, this.categories);
    const replaced = [...joined].flatMap(([productId, { kept }]) =>
      kept ? [{ product_id: productId, kept: [...kept] }] : [],
    );
    if (replaced.length)
      await sql`
        DELETE FROM commerce_product_categories m
        USING jsonb_to_recordset(${JSON.stringify(replaced)}::jsonb) AS r(product_id uuid, kept jsonb)
        WHERE m.workspace_id = ${this.scope.workspaceId} AND m.project_id = ${this.scope.projectId}
          AND m.product_id = r.product_id AND NOT r.kept ? m.category_id::text`.execute(this.db);
    await addMemberships(
      this.db,
      this.scope,
      [...joined].flatMap(([productId, { added }]) =>
        [...added].map(([categoryId, observationId]) => ({ productId, categoryId, observationId })),
      ),
    );
  }

  async parents(items: readonly CatalogOutline[]) {
    if (!this.categories.size) return;
    const rows = await this.db
      .selectFrom('commerce_categories')
      .select(['id', 'parent_category_id'])
      .where('workspace_id', '=', this.scope.workspaceId)
      .where('project_id', '=', this.scope.projectId)
      .execute();
    const forest = new CategoryForest(new Map(rows.map((row) => [row.id, row.parent_category_id])));
    const links: { id: string; parent_id: string }[] = [];
    for (const node of proposedTree(items).values()) {
      const id = this.categories.get(node.key);
      const parent_id = node.parent_key ? this.categories.get(node.parent_key) : undefined;
      if (id && parent_id && forest.move(id, parent_id)) links.push({ id, parent_id });
    }
    await linkParents(this.db, this.scope, links);
  }
}
