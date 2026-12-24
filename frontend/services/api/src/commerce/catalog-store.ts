import { randomUUID } from 'node:crypto';
import { sql, type Insertable, type Selectable } from 'kysely';

import { catalogImportStageSchema } from '@citeladder/contracts/commerce-suite';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { ApiError } from '../errors.ts';
import { chunksOf } from '../lists.ts';
import { record } from '../db/json.ts';
import type { CommerceProducts, CommerceProductObservations } from '../generated/db-schema.ts';
import { categoryKey, isCategoryName, UNCATEGORIZED_KEY } from './projection-facts.ts';
import { commerceMissing, type CommerceScope } from './reads.ts';

const IMPORT_KINDS = new Set<unknown>(catalogImportStageSchema.shape.source_format.options);
export const importedSource = (provenance: unknown) => IMPORT_KINDS.has(record(provenance).kind);
export const lockedSource = (provenance: unknown) =>
  record(provenance).kind === 'edit' || importedSource(provenance);

export async function lockCatalog(db: Database, scope: CommerceScope) {
  const project = await db
    .selectFrom('projects')
    .select('id')
    .where('workspace_id', '=', scope.workspaceId)
    .where('id', '=', scope.projectId)
    .forNoKeyUpdate()
    .executeTakeFirst();
  if (!project) commerceMissing('Project not found');
}

const lastTurn = new Map<string, Promise<unknown>>();

const catalogBusy = () =>
  new ApiError(409, 'Another change to this catalog is still being saved. Try again shortly.', {
    retryable: true,
  });

async function inTurn<T>(projectId: string, work: () => Promise<T>): Promise<T> {
  let state: 'waiting' | 'started' | 'left' = 'waiting';
  const turn = (lastTurn.get(projectId) ?? Promise.resolve()).then(() => {
    if (state === 'left') throw catalogBusy();
    state = 'started';
    return work();
  });
  const settled = turn.catch(() => undefined);
  lastTurn.set(projectId, settled);
  void settled.then(() => {
    if (lastTurn.get(projectId) === settled) lastTurn.delete(projectId);
  });
  let timer: NodeJS.Timeout | undefined;
  const waited = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      if (state !== 'waiting') return;
      state = 'left';
      reject(catalogBusy());
    }, policy.commerce.catalog_turn_wait_ms);
  });
  try {
    return await Promise.race([turn, waited]);
  } finally {
    clearTimeout(timer);
  }
}

export function writeCatalog<T>(
  db: Database,
  scope: CommerceScope,
  work: (trx: Database) => Promise<T>,
): Promise<T> {
  if (db.isTransaction) return work(db);
  return inTurn(scope.projectId, () => db.transaction().execute(work));
}

type StoredProduct = Selectable<CommerceProducts>;
export const blankProduct = (scope: CommerceScope, url: string): StoredProduct => ({
  id: randomUUID(),
  workspace_id: scope.workspaceId,
  project_id: scope.projectId,
  canonical_url: url,
  name: '',
  description: '',
  brand: '',
  price: null,
  price_max: null,
  list_price: null,
  image_url: '',
  image_count: null,
  currency: '',
  sku: null,
  gtin: null,
  mpn: null,
  observed_external_id: '',
  variants: [],
  attributes: {},
  field_sources: {},
  lifecycle_state: 'active',
  created_at: new Date(),
  updated_at: new Date(),
});

type NewProduct = Omit<StoredProduct, 'field_sources'> & { field_sources: unknown };

export async function insertProducts(db: Database, rows: readonly NewProduct[]) {
  if (!rows.length) return;
  await db
    .insertInto('commerce_products')
    .values(
      rows.map((row) => ({
        ...row,
        variants: JSON.stringify(row.variants),
        attributes: JSON.stringify(row.attributes),
        field_sources: JSON.stringify(row.field_sources),
      })),
    )
    .execute();
}

export async function newProduct(
  db: Database,
  scope: CommerceScope,
  url: string,
): Promise<StoredProduct> {
  const row = blankProduct(scope, url);
  await insertProducts(db, [row]);
  return row;
}

const newCategory = (scope: CommerceScope, name: string) => ({
  id: randomUUID(),
  workspace_id: scope.workspaceId,
  project_id: scope.projectId,
  name: name.trim(),
  normalized_name: categoryKey(name),
  role: 'unknown',
  canonical_url: '',
  field_sources: '{}',
  source_analysis_id: null,
  projector_version: policy.commerce.projector_version,
  created_at: new Date(),
  updated_at: new Date(),
});

async function roomForCategories(db: Database, scope: CommerceScope, added: number) {
  const { count } = await db
    .selectFrom('commerce_categories')
    .select(db.fn.countAll<string>().as('count'))
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .executeTakeFirstOrThrow();
  const most = policy.commerce.categories_max;
  if (Number(count) + added > most)
    throw new ApiError(
      422,
      `A project can hold ${most.toLocaleString('en-US')} product categories, and this change would go over that. Use categories it already has`,
      { code: 'payload_too_large' },
    );
}

export async function categoriesByName(
  db: Database,
  scope: CommerceScope,
  names: ReadonlyMap<string, string>,
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  for (const batch of chunksOf([...names], policy.commerce.import_write_rows)) {
    const rows = await db // NOSONAR
      .selectFrom('commerce_categories')
      .select(['id', 'normalized_name'])
      .where('workspace_id', '=', scope.workspaceId)
      .where('project_id', '=', scope.projectId)
      .where(
        'normalized_name',
        'in',
        batch.map(([key]) => key),
      )
      .execute();
    for (const row of rows) found.set(row.normalized_name, row.id);
    const missing = batch.flatMap(([key, name]) => {
      if (!isCategoryName(name)) throw new Error('A catalog category needs a real name');
      return found.has(key) ? [] : [newCategory(scope, name)];
    });
    if (missing.length) await roomForCategories(db, scope, missing.length); // NOSONAR
    if (missing.length) await db.insertInto('commerce_categories').values(missing).execute(); // NOSONAR
    for (const row of missing) found.set(row.normalized_name, row.id);
  }
  return found;
}

export async function categoryByName(db: Database, scope: CommerceScope, name: string) {
  const normalized = categoryKey(name);
  if (!isCategoryName(name)) throw new Error('A catalog category needs a real name');
  const existing = await db
    .selectFrom('commerce_categories')
    .selectAll()
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('normalized_name', '=', normalized)
    .executeTakeFirst();
  if (existing) return existing;
  return db
    .insertInto('commerce_categories')
    .values(newCategory(scope, name))
    .returningAll()
    .executeTakeFirstOrThrow();
}

export async function setCategoryParent(
  db: Database,
  scope: CommerceScope,
  link: { childId: string; parentId: string; replace: boolean },
) {
  if (link.childId === link.parentId) return;
  const ws = scope.workspaceId,
    project = scope.projectId;
  const { rows } = await sql<{ cycle: boolean }>`
    WITH RECURSIVE up(id) AS (
      SELECT ${link.parentId}::uuid
      UNION
      SELECT c.parent_category_id FROM commerce_categories c JOIN up ON c.id = up.id
      WHERE c.workspace_id = ${ws} AND c.project_id = ${project}
        AND c.parent_category_id IS NOT NULL
    )
    SELECT EXISTS (SELECT 1 FROM up WHERE id = ${link.childId}) AS cycle`.execute(db);
  if (rows[0]?.cycle) return;
  await db
    .updateTable('commerce_categories')
    .set({ parent_category_id: link.parentId, updated_at: new Date() })
    .where('workspace_id', '=', ws)
    .where('project_id', '=', project)
    .where('id', '=', link.childId)
    .where((eb) =>
      link.replace
        ? eb.or([
            eb('parent_category_id', 'is', null),
            eb('parent_category_id', '!=', link.parentId),
          ])
        : eb('parent_category_id', 'is', null),
    )
    .execute();
}

export async function linkParents(
  db: Database,
  scope: CommerceScope,
  links: readonly { id: string; parent_id: string }[],
) {
  if (!links.length) return;
  await sql`
    UPDATE commerce_categories c SET parent_category_id = r.parent_id, updated_at = ${new Date()}
    FROM jsonb_to_recordset(${JSON.stringify(links)}::jsonb) AS r(id uuid, parent_id uuid)
    WHERE c.id = r.id AND c.workspace_id = ${scope.workspaceId}
      AND c.project_id = ${scope.projectId}`.execute(db);
}

export function productCategories(db: Database, scope: CommerceScope, productId: string) {
  return db
    .selectFrom('commerce_product_categories as m')
    .innerJoin('commerce_categories as c', (join) =>
      join.onRef('c.id', '=', 'm.category_id').onRef('c.workspace_id', '=', 'm.workspace_id'),
    )
    .where('m.workspace_id', '=', scope.workspaceId)
    .where('m.project_id', '=', scope.projectId)
    .where('m.product_id', '=', productId)
    .where('c.normalized_name', '!=', UNCATEGORIZED_KEY);
}

type MembershipWrite = { productId: string; categoryId: string; observationId: string | null };

export async function addMemberships(
  db: Database,
  scope: CommerceScope,
  writes: readonly MembershipWrite[],
) {
  for (const batch of chunksOf(writes, policy.commerce.import_write_rows))
    await db // NOSONAR
      .insertInto('commerce_product_categories')
      .values(
        batch.map((write) => ({
          id: randomUUID(),
          workspace_id: scope.workspaceId,
          project_id: scope.projectId,
          product_id: write.productId,
          category_id: write.categoryId,
          source_observation_id: write.observationId,
          created_at: new Date(),
        })),
      )
      .onConflict((oc) =>
        oc
          .columns(['product_id', 'category_id'])
          .doUpdateSet({ source_observation_id: (eb) => eb.ref('excluded.source_observation_id') })
          .where('commerce_product_categories.source_observation_id', 'is', null),
      )
      .execute();
}

export const addMembership = (
  db: Database,
  scope: CommerceScope,
  productId: string,
  categoryId: string,
  observationId: string | null,
) => addMemberships(db, scope, [{ productId, categoryId, observationId }]);

type Evidence = Pick<Insertable<CommerceProductObservations>, 'source_kind' | 'observed_fields'> &
  Partial<
    Pick<
      Insertable<CommerceProductObservations>,
      | 'csv_import_id'
      | 'csv_row_number'
      | 'source_analysis_id'
      | 'source_artifact_id'
      | 'extractor_version'
      | 'classifier_version'
      | 'importer_version'
      | 'projector_version'
      | 'edit_version'
    >
  >;

export function editedField(sources: Record<string, unknown>, field: string) {
  const source = sources[field];
  return (
    typeof source === 'object' && source !== null && 'kind' in source && source.kind === 'edit'
  );
}

export const productObservation = (
  scope: CommerceScope,
  productId: string,
  evidence: Evidence,
) => ({
  id: randomUUID(),
  workspace_id: scope.workspaceId,
  project_id: scope.projectId,
  product_id: productId,
  csv_import_id: null,
  csv_row_number: null,
  source_analysis_id: null,
  source_artifact_id: null,
  extractor_version: '',
  classifier_version: '',
  importer_version: '',
  projector_version: '',
  edit_version: '',
  created_at: new Date(),
  ...evidence,
});

export async function appendObservations(
  db: Database,
  rows: readonly ReturnType<typeof productObservation>[],
) {
  if (rows.length) await db.insertInto('commerce_product_observations').values(rows).execute();
}

export async function appendObservation(
  db: Database,
  scope: CommerceScope,
  productId: string,
  evidence: Evidence,
) {
  const row = productObservation(scope, productId, evidence);
  await appendObservations(db, [row]);
  return row.id;
}
