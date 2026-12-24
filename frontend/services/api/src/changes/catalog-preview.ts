import { catalogImportSchema } from '@citeladder/contracts/commerce-suite';
import type { Selectable } from 'kysely';
import type { z } from 'zod';
import { catalogValuesSchema, type CatalogVariant } from '../commerce/catalog-rows.ts';
import type { ChangeObserver, ChangingProduct } from '../commerce/import-products.ts';
import type { CommerceScope } from '../commerce/reads.ts';
import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { jsonObjects } from '../db/json.ts';
import type { CommerceProducts } from '../generated/db-schema.ts';
import { chunksOf } from '../lists.ts';
import { changedRows, given, words, type PreviewRow } from './kind.ts';

const FIELDS = catalogValuesSchema.keyof().exclude(['name']).options;

type Product = Pick<Selectable<CommerceProducts>, 'id' | 'name' | (typeof FIELDS)[number]>;

export async function productCategories(
  db: Database,
  scope: CommerceScope,
  ids: readonly string[],
): Promise<ReadonlyMap<string, readonly string[]>> {
  if (!ids.length) return new Map();
  const rows = await db
    .selectFrom('commerce_product_categories as link')
    .innerJoin('commerce_categories as category', (join) =>
      join
        .onRef('category.id', '=', 'link.category_id')
        .onRef('category.workspace_id', '=', 'link.workspace_id')
        .onRef('category.project_id', '=', 'link.project_id'),
    )
    .select(['link.product_id', 'category.name'])
    .where('link.workspace_id', '=', scope.workspaceId)
    .where('link.project_id', '=', scope.projectId)
    .where('link.product_id', 'in', ids)
    .orderBy('category.name')
    .execute();
  return new Map(
    [...Map.groupBy(rows, (row) => row.product_id)].map(([id, links]) => [
      id,
      links.map((link) => link.name),
    ]),
  );
}

type Outcomes = z.output<typeof catalogImportSchema>['row_outcomes'];
type ShownProduct = Readonly<{
  product: Product;
  categories: readonly string[];
  variants: string | null;
}>;

const touched = (db: Database, scope: CommerceScope, ids: readonly string[]) =>
  db
    .selectFrom('commerce_products')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('id', 'in', ids)
    .orderBy('name')
    .orderBy('id');

const VARIANT_LABELS = {
  title: '',
  sku: 'SKU ',
  gtin: 'GTIN ',
  price: 'price ',
  url: '',
} satisfies Record<keyof CatalogVariant, string>;

const variantText = (variant: Readonly<Record<string, unknown>>) =>
  Object.entries(VARIANT_LABELS)
    .flatMap(([field, label]) => given(field, variant[field]).map((row) => `${label}${row.value}`))
    .join(', ');

const variantsText = (variants: unknown) =>
  jsonObjects(variants, 'commerce_products.variants').map(variantText).join('\n');

export class ChangedProducts implements ChangeObserver {
  private readonly held = new Map<string, ShownProduct>();
  private variantChars = 0;

  get tooMany(): boolean {
    const { proposal_preview_rows_max: rows, proposal_preview_max_chars: chars } = policy.agent;
    return this.held.size > rows || this.variantChars > chars;
  }

  wants(productId: string, change: { variants: boolean }): boolean {
    if (this.tooMany) return false;
    const held = this.held.get(productId);
    return !held || (change.variants && held.variants === null);
  }

  changing({ product, categories, variants }: ChangingProduct) {
    const { field_sources: _sources, variants: _listed, ...shown } = product;
    const text = variants === null ? null : variantsText(variants);
    this.variantChars += text?.length ?? 0;
    const first = this.held.get(product.id) ?? { product: shown, categories };
    this.held.set(product.id, { ...first, variants: text });
  }

  before(productId: string): ShownProduct | undefined {
    return this.held.get(productId);
  }
}

function productRows({ product, categories, variants }: ShownProduct): PreviewRow[] {
  return [
    { label: 'Name', value: product.name },
    ...FIELDS.flatMap((field) => given(words(field), product[field])),
    ...given('categories', categories),
    ...given('variants', variants),
  ];
}

function updatedRows(prior: ShownProduct, after: ShownProduct): PreviewRow[] {
  const changes = changedRows({ now: productRows(prior), after: productRows(after) });
  return changes.length
    ? [{ label: 'Updated product', value: prior.product.name }, ...changes]
    : [];
}

function createdRow(after: ShownProduct): PreviewRow {
  const details = productRows(after).slice(1);
  return {
    label: 'New product',
    value: [after.product.name, ...details.map((row) => `${row.label}: ${row.value}`)].join('\n'),
  };
}

async function shownVariants(db: Database, scope: CommerceScope, ids: readonly string[]) {
  if (!ids.length) return new Map<string, string>();
  const rows = await touched(db, scope, ids).select(['id', 'variants']).execute();
  return new Map(rows.map((row) => [row.id, variantsText(row.variants)]));
}

export async function importedRows(
  db: Database,
  scope: CommerceScope,
  { changed, outcomes }: Readonly<{ changed: ChangedProducts; outcomes: Outcomes }>,
): Promise<PreviewRow[]> {
  const written = [
    ...new Set(
      outcomes.flatMap((row) => (row.status === 'unchanged' ? [] : (row.product_id ?? []))),
    ),
  ];
  if (!written.length) return [];
  const ordered = await touched(db, scope, written).select('id').execute();
  const updated: PreviewRow[] = [];
  const created: PreviewRow[] = [];
  for (const batch of chunksOf(ordered, policy.commerce.import_write_rows)) {
    const ids = batch.map((row) => row.id);
    const products = await touched(db, scope, ids) // NOSONAR
      .select(['id', 'name', ...FIELDS])
      .execute();
    const variants = await shownVariants(
      db,
      scope,
      ids.filter((id) => changed.before(id)?.variants !== null), // NOSONAR
    );
    const categories = await productCategories(db, scope, ids); // NOSONAR
    for (const product of products) {
      const after = {
        product,
        categories: categories.get(product.id) ?? [],
        variants: variants.get(product.id) ?? null,
      };
      const prior = changed.before(product.id);
      if (prior) updated.push(...updatedRows(prior, after));
      else created.push(createdRow(after));
    }
  }
  return [...updated, ...created];
}

export async function importOutcomes(
  db: Database,
  scope: CommerceScope,
  importId: string,
): Promise<Outcomes> {
  const row = await db
    .selectFrom('commerce_csv_imports')
    .select('row_outcomes')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('id', '=', importId)
    .executeTakeFirstOrThrow();
  return catalogImportSchema.shape.row_outcomes.parse(row.row_outcomes);
}
