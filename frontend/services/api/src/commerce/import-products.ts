import { sql, type Selectable } from 'kysely';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { jsonObject } from '../db/json.ts';
import type { CommerceProducts } from '../generated/db-schema.ts';
import type { CatalogValues, CatalogVariant } from './catalog-rows.ts';
import { importedBaseline } from './edits.ts';
import { categoryKey } from './projection-facts.ts';
import type { CommerceScope } from './reads.ts';

const IMPORTED_COLUMNS = [
  'id',
  'canonical_url',
  'name',
  'description',
  'brand',
  'price',
  'price_max',
  'currency',
  'sku',
  'gtin',
  'mpn',
  'image_url',
  'image_count',
  'field_sources',
] as const satisfies readonly (keyof CommerceProducts)[];
type StoredProduct = Pick<Selectable<CommerceProducts>, (typeof IMPORTED_COLUMNS)[number]>;
export type Product = Omit<StoredProduct, 'field_sources'> & {
  field_sources: Record<string, unknown>;
  variants?: CatalogVariant[];
};
type Identity = {
  canonical_url?: string | null;
  sku?: string | null;
  gtin?: string | null;
  name?: string | null;
  brand?: string | null;
};
export type ChangingProduct = Readonly<{
  product: Product;
  categories: readonly string[];
  variants: unknown;
}>;
export type ChangeObserver = Readonly<{
  wants: (productId: string, change: { variants: boolean }) => boolean;
  changing: (before: ChangingProduct) => void;
}>;
type HeldKeys = { current: readonly string[]; replaced: readonly string[] };
export type Match = { kind: 'none' } | { kind: 'one'; productId: string } | { kind: 'several' };

const identityKeys = (row: Identity) =>
  [
    row.canonical_url ? `url:${row.canonical_url}` : '',
    row.sku ? `sku:${row.sku}` : '',
    row.gtin ? `gtin:${row.gtin}` : '',
  ].filter(Boolean);
const nameKey = (row: Identity) =>
  row.name ? `name:${categoryKey(row.brand ?? '')}|${categoryKey(row.name)}` : '';

export function searchedKeys(values: CatalogValues): string[] {
  const keys = identityKeys(values);
  return keys.length ? keys : [nameKey(values)].filter(Boolean);
}

function heldKeys(row: Identity & { field_sources: Record<string, unknown> }): HeldKeys {
  const imported = (field: keyof Identity) => {
    const value = importedBaseline(row.field_sources, field);
    return typeof value === 'string' ? value : null;
  };
  return {
    current: [...identityKeys(row), nameKey(row)].filter(Boolean),
    replaced: identityKeys({
      canonical_url: imported('canonical_url'),
      sku: imported('sku'),
      gtin: imported('gtin'),
    }),
  };
}

const catalogRows = (db: Database, scope: CommerceScope) =>
  db
    .selectFrom('commerce_products')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId);

export const importedProduct = (row: StoredProduct): Product => ({
  ...row,
  field_sources: jsonObject(row.field_sources, 'commerce_products.field_sources'),
});

export class ProductIndex {
  private readonly held = new Map<string, HeldKeys>();
  private readonly current = new Map<string, Set<string>>();
  private readonly replaced = new Map<string, Set<string>>();
  active = 0;

  static async load(db: Database, scope: CommerceScope, searched: ReadonlySet<string>) {
    const index = new ProductIndex();
    const size = policy.commerce.import_scan_rows;
    let after: string | undefined;
    for (;;) {
      let page = catalogRows(db, scope)
        .select([
          'id',
          'canonical_url',
          'sku',
          'gtin',
          'name',
          'brand',
          'field_sources',
          'lifecycle_state',
        ])
        .orderBy('id')
        .limit(size);
      if (after !== undefined) page = page.where('id', '>', after);
      const rows = await page.execute(); // NOSONAR
      index.active += rows.filter((row) => row.lifecycle_state === 'active').length;
      for (const row of rows) {
        const keys = heldKeys({
          ...row,
          field_sources: jsonObject(row.field_sources, 'commerce_products.field_sources'),
        });
        if ([...keys.current, ...keys.replaced].some((key) => searched.has(key)))
          index.hold(row.id, keys);
      }
      after = rows.at(-1)?.id;
      if (rows.length < size) return index;
    }
  }

  private hold(id: string, keys: HeldKeys) {
    const prior = this.held.get(id);
    for (const key of prior?.current ?? []) this.current.get(key)?.delete(id);
    for (const key of prior?.replaced ?? []) this.replaced.get(key)?.delete(id);
    this.held.set(id, keys);
    const add = (map: Map<string, Set<string>>, key: string) => {
      const ids = map.get(key);
      if (ids) ids.add(id);
      else map.set(key, new Set([id]));
    };
    for (const key of keys.current) add(this.current, key);
    for (const key of keys.replaced) add(this.replaced, key);
  }

  put(row: Product) {
    if (!this.held.has(row.id)) this.active++;
    this.hold(row.id, heldKeys(row));
  }

  match(values: CatalogValues): Match {
    const found = firstTwo(this.current, searchedKeys(values));
    return found.kind === 'none' ? firstTwo(this.replaced, identityKeys(values)) : found;
  }
}

function firstTwo(map: ReadonlyMap<string, ReadonlySet<string>>, keys: readonly string[]): Match {
  let first: string | undefined;
  for (const key of keys)
    for (const id of map.get(key) ?? []) {
      if (first !== undefined && id !== first) return { kind: 'several' };
      first = id;
    }
  return first === undefined ? { kind: 'none' } : { kind: 'one', productId: first };
}

export class MatchedProducts {
  private readonly db: Database;
  private readonly scope: CommerceScope;
  private readonly names = new Map<string, readonly string[]>();
  private readonly rows = new Map<string, Product>();
  private readonly memberships = new Map<string, Set<string>>();
  private readonly compared = new Map<string, { listed: CatalogVariant[]; same: boolean }>();

  constructor(db: Database, scope: CommerceScope) {
    this.db = db;
    this.scope = scope;
  }

  async load(ids: Iterable<string>) {
    const missing = [...new Set(ids)].filter((id) => !this.rows.has(id));
    if (!missing.length) return;
    const stored = catalogRows(this.db, this.scope).where('id', 'in', missing);
    const rows = await stored.select(IMPORTED_COLUMNS).execute();
    const joined = await this.db
      .selectFrom('commerce_product_categories as m')
      .innerJoin('commerce_categories as c', (join) =>
        join
          .onRef('c.id', '=', 'm.category_id')
          .onRef('c.workspace_id', '=', 'm.workspace_id')
          .onRef('c.project_id', '=', 'm.project_id'),
      )
      .select(['m.product_id', 'c.normalized_name', 'c.name'])
      .where('m.workspace_id', '=', this.scope.workspaceId)
      .where('m.project_id', '=', this.scope.projectId)
      .where('m.product_id', 'in', missing)
      .orderBy('c.name')
      .execute();
    const categories = Map.groupBy(joined, (row) => row.product_id);
    for (const row of rows) {
      this.rows.set(row.id, importedProduct(row));
      const held = categories.get(row.id) ?? [];
      this.names.set(
        row.id,
        held.map((category) => category.name),
      );
      this.joins(
        row.id,
        held.map((category) => category.normalized_name),
      );
    }
  }

  async before(product: Product, change: { variants: boolean }): Promise<ChangingProduct> {
    const listed = change.variants
      ? await catalogRows(this.db, this.scope)
          .select('variants')
          .where('id', '=', product.id)
          .executeTakeFirst()
      : null;
    return {
      product,
      categories: this.names.get(product.id) ?? [],
      variants: listed?.variants ?? null,
    };
  }

  async get(id: string): Promise<Product> {
    await this.load([id]);
    const row = this.rows.get(id);
    if (!row) throw new Error('A matched catalog product is missing');
    return row;
  }

  async compareVariants(listed: ReadonlyMap<string, CatalogVariant[]>) {
    if (!listed.size) return;
    const { rows } = await sql<{ id: string; same: boolean }>`
      SELECT p.id, p.variants = r.variants AS same
      FROM jsonb_to_recordset(${JSON.stringify([...listed].map(([id, variants]) => ({ id, variants })))}::jsonb) AS r(id uuid, variants jsonb)
      JOIN commerce_products p ON p.id = r.id
      WHERE p.workspace_id = ${this.scope.workspaceId}
        AND p.project_id = ${this.scope.projectId}`.execute(this.db);
    for (const { id, same } of rows) this.compared.set(id, { listed: listed.get(id) ?? [], same });
  }

  async holdsVariants(product: Product, listed: CatalogVariant[]): Promise<boolean> {
    if (!listed.length) return true;
    if (product.variants) return JSON.stringify(product.variants) === JSON.stringify(listed);
    if (this.compared.get(product.id)?.listed !== listed)
      await this.compareVariants(new Map([[product.id, listed]]));
    return this.compared.get(product.id)?.same ?? false;
  }

  put(row: Product) {
    this.rows.set(row.id, row);
  }

  release() {
    this.rows.clear();
    this.compared.clear();
    this.memberships.clear();
    this.names.clear();
  }

  joins(productId: string, names: readonly string[]) {
    const keys = this.memberships.get(productId) ?? new Set<string>();
    const fresh = names.map(categoryKey).filter((key) => !keys.has(key));
    for (const key of fresh) keys.add(key);
    this.memberships.set(productId, keys);
    return fresh.length > 0;
  }
}
