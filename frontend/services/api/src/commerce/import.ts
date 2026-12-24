import { createHash, randomUUID } from 'node:crypto';
import {
  catalogImportSchema,
  catalogImportStageSchema,
  type CatalogImport,
} from '@citeladder/contracts/commerce-suite';
import { sql, type Selectable } from 'kysely';

import { budget, spendBudget } from '../abuse/usage.ts';
import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { jsonObjects } from '../db/json.ts';
import type { CommerceCsvImports } from '../generated/db-schema.ts';
import { ApiError } from '../errors.ts';
import { HeldText } from '../held-text.ts';
import { IntegrationError } from '../integrations/client.ts';
import {
  blankProduct,
  editedField,
  lockCatalog,
  productObservation,
  writeCatalog,
} from './catalog-store.ts';
import {
  importedProduct,
  MatchedProducts,
  ProductIndex,
  type Match,
  type ChangeObserver,
  type Product,
} from './import-products.ts';
import { ImportWrites } from './import-writes.ts';
import {
  activeProductLimit,
  CATALOG_FULL,
  CATEGORIES_FULL,
  refusedForSpace,
} from './catalog-full.ts';
import { commerceMissing, type CommerceScope } from './reads.ts';
import { catalogChanged } from './catalog-revisions.ts';
import { shelfPolicy } from './shelf-parsing.ts';
import {
  catalogValuesSchema,
  type CatalogItem,
  type CatalogValues,
  type CatalogVariant,
} from './catalog-rows.ts';
import { HeldCatalog } from './held-catalog.ts';
import { catalogItemsAsync, catalogOutlineAsync } from './catalog-read.ts';
import {
  categoriesWithoutRoom,
  keptCategories,
  treeProposal,
  type CatalogFormat,
  type CatalogOutline,
} from './catalog-sources.ts';
import { categorySet, comparable, editHolds } from './edits.ts';
import { categoryKey } from './projection-facts.ts';
import { widen } from '../widen.ts';

type Outcome = CatalogImport['row_outcomes'][number];
type ImportRow = Omit<Selectable<CommerceCsvImports>, 'raw_payload'>;
const IMPORT_COLUMNS = [
  'id',
  'workspace_id',
  'project_id',
  'content_hash',
  'source_format',
  'source_ref',
  'filename',
  'content_type',
  'row_outcomes',
  'excluded_categories',
  'created_count',
  'updated_count',
  'unchanged_count',
  'rejected_count',
  'importer_version',
  'created_at',
  'applied_at',
] as const satisfies readonly (keyof ImportRow)[];
type ParsedItem = Extract<CatalogItem, { kind: 'item' }>;

function editAware(
  sources: Record<string, unknown>,
  values: CatalogValues,
  categories: readonly string[],
  provenance: Record<string, unknown>,
) {
  const applied = catalogValuesSchema.parse(
    Object.fromEntries(
      Object.entries(values).filter(
        ([field, value]) => !editHolds(sources, field, comparable(field, value)),
      ),
    ),
  );
  if (applied.price === undefined) delete applied.price_max;
  const keys = categorySet(categories);
  if (!keys.length || editHolds(sources, 'categories', keys))
    return { applied, added: widen<string[]>([]), replaces: false };
  const replaces = editedField(sources, 'categories');
  sources.categories = { ...provenance, keys };
  return { applied, added: [...categories], replaces };
}

const outcome = (rowNumber: number, status: Outcome['status'], productId: string): Outcome => ({
  row_number: rowNumber,
  status,
  product_id: productId,
  error_code: '',
  detail: '',
});
const rejected = (rowNumber: number, errorCode: string, detail: string): Outcome => ({
  row_number: rowNumber,
  status: 'rejected',
  product_id: null,
  error_code: errorCode,
  detail,
});

const numeric = (value: string | number | null | undefined) =>
  value === null || value === undefined ? null : Number(value);
const stored = (value: number | null) => (value === null ? null : String(value));

function changes(product: Product, applied: CatalogValues) {
  return Object.entries(applied).some(([field, value]) => {
    const previous = product[field as keyof CatalogValues];
    return field === 'price' || field === 'price_max'
      ? numeric(previous) !== value
      : (previous ?? '') !== value;
  });
}

const aliasOf = (product: Product, url: string | undefined) =>
  product.canonical_url && url && product.canonical_url !== url ? url : undefined;

function rowColumns(
  product: Product,
  applied: CatalogValues,
  { variants, held }: { variants: CatalogVariant[]; held: boolean },
) {
  const priceMax = applied.price === undefined ? undefined : (applied.price_max ?? null);
  const changed =
    changes(product, applied) || (priceMax === null && product.price_max !== null) || !held;
  const after = (sources: Record<string, unknown>): Product => ({
    ...product,
    ...applied,
    price: applied.price === undefined ? product.price : String(applied.price),
    price_max: priceMax === undefined ? product.price_max : stored(priceMax),
    ...(variants.length ? { variants } : {}),
    field_sources: sources,
  });
  return { changed, after };
}

type ImportRun = {
  scope: CommerceScope;
  index: ProductIndex;
  products: MatchedProducts;
  writes: ImportWrites;
  importId: string;
  format: CatalogFormat;
  excluded: ReadonlySet<string>;
  withoutRoom: ReadonlySet<string>;
  cleared: ReadonlySet<string>;
  created: Set<string>;
  observer: ChangeObserver | undefined;
};

function refusedRow({ index }: ImportRun, rowNumber: number, match: Match): Outcome | null {
  if (match.kind === 'several')
    return rejected(
      rowNumber,
      'identity_conflict',
      'Its URL, SKU, GTIN or name belong to different products',
    );
  if (match.kind === 'one' || index.active < policy.commerce.import_catalog_products_max)
    return null;
  return rejected(
    rowNumber,
    CATALOG_FULL,
    `The catalog already holds ${activeProductLimit()}, so no new product was added`,
  );
}

function rowObservation(
  run: ImportRun,
  item: ParsedItem,
  { productId, alias }: { productId: string; alias: string | undefined },
) {
  return productObservation(run.scope, productId, {
    source_kind: 'csv',
    csv_import_id: run.importId,
    csv_row_number: item.row_number,
    observed_fields: JSON.stringify({
      ...item.values,
      ...(item.variants.length ? { variants: item.variants } : {}),
      categories: item.paths.map((path) => path.join(' > ')),
      ...(alias ? { alias_url: alias } : {}),
    }),
    importer_version: policy.commerce.importer_version,
  });
}

async function observeChange(run: ImportRun, product: Product, change: { variants: boolean }) {
  if (run.created.has(product.id) || !run.observer?.wants(product.id, change)) return;
  run.observer.changing(await run.products.before(product, change));
}

function missedCategories(
  item: ParsedItem,
  { withoutRoom, cleared }: Pick<ImportRun, 'withoutRoom' | 'cleared'>,
) {
  const wanted = withoutRoom.size ? keptCategories(item.paths, cleared) : [];
  const missed = wanted.filter((name) => withoutRoom.has(categoryKey(name)));
  return missed.length
    ? {
        error_code: CATEGORIES_FULL,
        detail: `The project cannot hold all categories of this catalog, so this product was imported without ${missed.length} of its categories`,
      }
    : {};
}

async function importItem(run: ImportRun, item: ParsedItem): Promise<Outcome> {
  const { scope, index, products, writes } = run;
  const values = { ...item.values };
  const match = index.match(values);
  const refusal = refusedRow(run, item.row_number, match);
  if (refusal) return refusal;
  const product =
    match.kind === 'one'
      ? await products.get(match.productId)
      : importedProduct(blankProduct(scope, values.canonical_url ?? ''));
  const alias = aliasOf(product, values.canonical_url);
  if (alias) delete values.canonical_url;
  const sources = { ...product.field_sources };
  const provenance = {
    kind: run.format,
    format: run.format,
    source_id: run.importId,
    row_number: item.row_number,
    version: policy.commerce.importer_version,
  };
  const categories = keptCategories(item.paths, run.excluded);
  const { applied, added, replaces } = editAware(sources, values, categories, provenance);
  const { variants } = item;
  const held = await products.holdsVariants(product, variants);
  const row = rowColumns(product, applied, { variants, held });
  const joined = products.joins(product.id, added);
  for (const field of Object.keys(applied)) sources[field] = provenance;
  if (variants.length) sources.variants = provenance;
  const observation = rowObservation(run, item, { productId: product.id, alias });
  const after = row.after(sources);
  const isNew = match.kind === 'none';
  const changed = row.changed || joined;
  if (isNew) run.created.add(product.id);
  else if (changed) await observeChange(run, product, { variants: !held });
  writes.product(after, isNew);
  writes.observe(observation);
  writes.categorize({ productId: product.id, observationId: observation.id, added, replaces });
  index.put(after);
  products.put(after);
  const status = changed ? 'updated' : 'unchanged';
  return {
    ...outcome(item.row_number, isNew ? 'created' : status, product.id),
    ...missedCategories(item, run),
  };
}

async function loadMatched({ index, products }: ImportRun, batch: readonly CatalogItem[]) {
  const matched = new Set<string>();
  const listed = new Map<string, CatalogVariant[]>();
  for (const item of batch) {
    if (item.kind !== 'item') continue;
    const match = index.match(item.values);
    if (match.kind !== 'one') continue;
    matched.add(match.productId);
    if (item.variants.length && !listed.has(match.productId))
      listed.set(match.productId, item.variants);
  }
  await products.load(matched);
  await products.compareVariants(listed);
}

async function importItems(run: ImportRun, catalog: HeldCatalog): Promise<Outcome[]> {
  const outcomes: Outcome[] = [];
  for (const batch of catalog.batches()) {
    await loadMatched(run, batch); // NOSONAR
    for (const item of batch)
      outcomes.push(
        item.kind === 'rejected'
          ? rejected(item.row_number, 'invalid_row', item.detail)
          : await importItem(run, item), // NOSONAR
      );
    await run.writes.flush(); // NOSONAR
    run.products.release();
  }
  await run.writes.parents(catalog.outlines);
  return outcomes;
}

async function explainSharedNames(db: Database, scope: CommerceScope, outcomes: Outcome[]) {
  const most = shelfPolicy.credited_products_max;
  const { rows } = await sql<{ ids: string[] }>`
    SELECT array_agg(id::text) AS ids FROM commerce_products
    WHERE workspace_id = ${scope.workspaceId} AND project_id = ${scope.projectId}
      AND lifecycle_state = 'active' AND name <> ''
    GROUP BY lower(brand), lower(name) HAVING count(*) > ${most}`.execute(db);
  const shared = new Set(rows.flatMap((row) => row.ids));
  for (const row of outcomes)
    if (row.product_id && shared.has(row.product_id) && !row.detail)
      row.detail = `More than ${most} products share this brand and name, so an answer that names it is credited to only ${most} of them. Give them different names.`;
}

export function resultOf(row: ImportRow): CatalogImport {
  return catalogImportSchema.parse({
    import_id: row.id,
    created: row.created_count,
    updated: row.updated_count,
    unchanged: row.unchanged_count,
    rejected: row.rejected_count,
    row_outcomes: jsonObjects(row.row_outcomes, 'commerce_csv_imports.row_outcomes').slice(
      0,
      policy.commerce.import_error_limit,
    ),
  });
}

async function categoryKeys(db: Database, scope: CommerceScope): Promise<ReadonlySet<string>> {
  const rows = await db
    .selectFrom('commerce_categories')
    .select('normalized_name')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .execute();
  return new Set(rows.map((row) => row.normalized_name));
}

async function stageOf(
  db: Database,
  scope: CommerceScope,
  row: ImportRow,
  items: CatalogOutline[],
) {
  const existing = await categoryKeys(db, scope);
  const leftOut = categoriesWithoutRoom(items, existing);
  return catalogImportStageSchema.parse({
    import_id: row.id,
    source_format: row.source_format,
    source_label: STORE_FORMATS.has(row.source_format) ? row.source_ref : row.filename,
    products: items.filter((item) => item.kind === 'item').length,
    rejected: items.filter((item) => item.kind === 'rejected').length,
    categories: treeProposal(items, existing).filter((node) => !leftOut.has(node.key)),
    ...(leftOut.size ? { categories_left_out: leftOut.size } : {}),
    result: row.applied_at ? resultOf(row) : null,
  });
}

function contentType(format: CatalogFormat, content: string) {
  const start = content.trimStart();
  if (format === 'shopify' || start.startsWith('{') || start.startsWith('['))
    return 'application/json';
  if (start.startsWith('<')) return 'application/xml';
  return (content.split('\n', 1)[0] ?? '').includes('\t')
    ? 'text/tab-separated-values'
    : 'text/csv';
}

const STORE_FORMATS: ReadonlySet<string> = new Set(['shopify', 'bigcommerce']);

type CatalogSource = {
  format: CatalogFormat;
  content: string | HeldText;
  label: string;
  synced?: boolean;
  partial?: boolean;
  items?: CatalogOutline[];
};

const tooManyCategories = (format: CatalogFormat) => {
  const most = policy.commerce.import_membership_max.toLocaleString('en-US');
  return new ApiError(
    422,
    STORE_FORMATS.has(format)
      ? `The store puts its products in more than ${most} categories in total, more than one import can hold`
      : `The file puts its products in more than ${most} categories in total; split it into smaller files`,
    { code: 'payload_too_large' },
  );
};

export function stageStoreSync(db: Database, scope: CommerceScope, source: CatalogSource) {
  return stageImport(db, scope, { ...source, synced: true }).catch(refuseStoreSync);
}

export function refuseStoreSync(error: unknown): never {
  if (!(error instanceof ApiError)) throw error;
  if (error.code === 'payload_too_large')
    throw new IntegrationError(
      'payload_too_large',
      'The store has more product categories than CiteLadder can hold',
    );
  if (error.status === 429)
    throw new IntegrationError('workspace_usage_limit_exceeded', error.message);
  throw error;
}

async function spendImportSize(trx: Database, scope: CommerceScope, content: string) {
  try {
    await spendBudget(trx, budget('catalog_import_kilobytes', process.env), scope.workspaceId, {
      amount: Math.ceil(Buffer.byteLength(content) / 1000),
    });
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 429) throw error;
    throw new ApiError(
      429,
      'The daily limit for catalog imports is reached. Try again after midnight UTC.',
      { code: error.code, headers: error.headers },
    );
  }
}

async function heldImport(
  trx: Database,
  scope: CommerceScope,
  { contentHash, synced }: Readonly<{ contentHash: string; synced: boolean }>,
) {
  const imports = trx
    .selectFrom('commerce_csv_imports')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId);
  let hash = contentHash;
  for (;;) {
    const held = await imports // NOSONAR
      .select([...IMPORT_COLUMNS, refusedForSpace.as('refused_for_space')])
      .where('content_hash', '=', hash)
      .executeTakeFirst();
    if (!held?.applied_at) return { hash, held };
    const replaced =
      synced &&
      (await imports // NOSONAR
        .select('id')
        .where('source_format', '=', held.source_format)
        .where('filename', '=', held.filename)
        .where('applied_at', '>', held.applied_at)
        .limit(1)
        .executeTakeFirst());
    if (!held.refused_for_space && !replaced) return { hash, held };
    hash = createHash('sha256').update(`${hash}\n${held.id}`).digest('hex');
  }
}

export async function stageImport(db: Database, scope: CommerceScope, source: CatalogSource) {
  const items = source.items ?? (await catalogOutlineAsync(source));
  const memberships = items.reduce(
    (total, item) =>
      total + (item.kind === 'item' ? new Set(item.paths.flat().map(categoryKey)).size : 0),
    0,
  );
  if (memberships > policy.commerce.import_membership_max) throw tooManyCategories(source.format);
  const content = source.content instanceof HeldText ? await source.content.read() : source.content;
  const contentHash = createHash('sha256')
    .update(`${source.format}\n`)
    .update(content)
    .digest('hex');
  const row = await writeCatalog(db, scope, async (trx) => {
    await lockCatalog(trx, scope);
    const { hash, held } = await heldImport(trx, scope, {
      contentHash,
      synced: source.synced ?? false,
    });
    if (held) return held;
    await spendImportSize(trx, scope, content);
    return trx
      .insertInto('commerce_csv_imports')
      .values({
        id: randomUUID(),
        workspace_id: scope.workspaceId,
        project_id: scope.projectId,
        content_hash: hash,
        source_format: source.format,
        source_ref: STORE_FORMATS.has(source.format) ? source.label : '',
        filename: source.label.slice(0, 255),
        content_type: contentType(source.format, content),
        raw_payload: content,
        row_outcomes: '[]',
        excluded_categories: '[]',
        created_count: 0,
        updated_count: 0,
        unchanged_count: 0,
        rejected_count: 0,
        importer_version: policy.commerce.importer_version,
        created_at: new Date(),
        applied_at: null,
      })
      .returning(IMPORT_COLUMNS)
      .executeTakeFirstOrThrow();
  });
  const stage = await stageOf(db, scope, row, items);
  return source.partial ? { ...stage, partial_catalog: { products_read: items.length } } : stage;
}

const importRow = (db: Database, scope: CommerceScope, importId: string) =>
  db
    .selectFrom('commerce_csv_imports')
    .select(IMPORT_COLUMNS)
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('id', '=', importId);

async function* stagedPieces(db: Database, scope: CommerceScope, id: string) {
  const size = 2 * policy.commerce.catalog_read.alone_min_chars;
  for (let from = 1; ; from += size) {
    const row = await importRow(db, scope, id) // NOSONAR
      .select(sql<string>`substr(raw_payload, ${from}::int, ${size}::int)`.as('piece'))
      .executeTakeFirst();
    if (!row?.piece) return;
    yield row.piece;
    if (row.piece.length < size) return;
  }
}

async function stagedItems(
  db: Database,
  scope: CommerceScope,
  { id, format }: Readonly<{ id: string; format: CatalogFormat }>,
) {
  const content = STORE_FORMATS.has(format)
    ? stagedPieces(db, scope, id)
    : (await importRow(db, scope, id).select('raw_payload').executeTakeFirst())?.raw_payload;
  return catalogItemsAsync({ format, content: content ?? '' });
}

export async function readImport(db: Database, scope: CommerceScope, importId: string) {
  const staged = await importRow(db, scope, importId).executeTakeFirst();
  if (!staged) commerceMissing('Import not found');
  const format = catalogImportStageSchema.shape.source_format.parse(staged.source_format);
  const catalog = staged.applied_at
    ? new HeldCatalog()
    : await stagedItems(db, scope, { id: staged.id, format });
  return { importId: staged.id, format, catalog };
}

export async function applyImport(
  db: Database,
  scope: CommerceScope,
  { importId, format, catalog }: Awaited<ReturnType<typeof readImport>>,
  excluded: readonly string[],
  observer?: ChangeObserver,
) {
  return writeCatalog(db, scope, async (trx) => {
    await lockCatalog(trx, scope);
    const row = await importRow(trx, scope, importId).forUpdate().executeTakeFirst();
    if (!row) commerceMissing('Import not found');
    if (row.applied_at) return resultOf(row);
    const cleared = new Set(excluded.map(categoryKey));
    const full = categoriesWithoutRoom(catalog.outlines, await categoryKeys(trx, scope));
    const run = {
      scope,
      index: await ProductIndex.load(trx, scope, catalog.searched),
      products: new MatchedProducts(trx, scope),
      writes: new ImportWrites(trx, scope),
      importId: row.id,
      format,
      excluded: new Set([...cleared, ...full]),
      withoutRoom: new Set([...full].filter((key) => !cleared.has(key))),
      cleared,
      created: new Set<string>(),
      observer,
    };
    const outcomes = await importItems(run, catalog);
    await explainSharedNames(trx, scope, outcomes);
    outcomes.sort(
      (a, b) =>
        Number(b.status === 'rejected') - Number(a.status === 'rejected') ||
        Number(b.detail !== '') - Number(a.detail !== '') ||
        a.row_number - b.row_number,
    );
    const counts = { created: 0, updated: 0, unchanged: 0, rejected: 0 };
    for (const entry of outcomes) counts[entry.status]++;
    const applied = await trx
      .updateTable('commerce_csv_imports')
      .set({
        row_outcomes: JSON.stringify(outcomes),
        excluded_categories: JSON.stringify([...cleared]),
        created_count: counts.created,
        updated_count: counts.updated,
        unchanged_count: counts.unchanged,
        rejected_count: counts.rejected,
        applied_at: new Date(),
      })
      .where('id', '=', row.id)
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .returning(IMPORT_COLUMNS)
      .executeTakeFirstOrThrow();
    await catalogChanged(trx, scope, { kind: 'import', id: row.id });
    return resultOf(applied);
  });
}
