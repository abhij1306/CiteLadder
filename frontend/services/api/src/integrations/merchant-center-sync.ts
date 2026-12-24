import { createHash, randomUUID } from 'node:crypto';
import { sql, type Insertable } from 'kysely';
import { z } from 'zod';

import { policy } from '../config.ts';
import { inTransaction, type Database } from '../db/database.ts';
import type { MerchantCenterProductStatuses } from '../generated/db-schema.ts';
import { merchantCatalogLabel } from '../commerce/catalog-full.ts';
import { applyImport, readImport, stageStoreSync } from '../commerce/import.ts';
import type { IntegrationClient } from './client.ts';
import { IntegrationError } from './client.ts';
import { integrationPolicy, type integrationSettings } from './config.ts';
import { insertImportArtifact } from './import-artifacts.ts';
import {
  feedEntry,
  feedGroupKey,
  merchantPageSize,
  merchantProducts,
  storableName,
  type MerchantProduct,
} from './merchant-center-products.ts';

type MerchantRun = Readonly<{
  id: string;
  workspace_id: string;
  connection_id: string;
  project_id: string;
  property_ref: string;
}>;

export type MerchantSync = {
  db: Database;
  run: MerchantRun;
  client: Pick<IntegrationClient, 'merchantProducts'>;
  settings: ReturnType<typeof integrationSettings>;
  signal: AbortSignal;
  fence: (db: Database) => Promise<unknown>;
  token: (rejected?: string) => Promise<string>;
  committed: () => void;
};

const DATASET = integrationPolicy.merchant_center_dataset;
const PROVIDER = 'merchant_center';
const STATUS_INSERT_BATCH = 500;
const cursorSchema = z.object({ page_token: z.string(), next_page_token: z.string() });

const productLimit = () => policy.commerce.import_max_rows;
const limits = policy.commerce.catalog_sources.merchant_center;

function runArtifacts(sync: MerchantSync) {
  return sync.db
    .selectFrom('integration_import_artifacts')
    .where('workspace_id', '=', sync.run.workspace_id)
    .where('sync_run_id', '=', sync.run.id)
    .where('dataset', '=', DATASET)
    .orderBy('fetched_at')
    .orderBy('id');
}

async function fetchPage(sync: MerchantSync, pageToken: string) {
  const token = await sync.token();
  try {
    return await sync.client.merchantProducts(token, sync.run.property_ref, pageToken);
  } catch (error) {
    if (!(error instanceof IntegrationError) || error.httpStatus !== 401) throw error;
    return sync.client.merchantProducts(await sync.token(token), sync.run.property_ref, pageToken);
  }
}

async function persistPage(
  sync: MerchantSync,
  page: Readonly<{ pageToken: string; nextPageToken: string; encoded: string }>,
  {
    count,
    catalogBytes,
    capped,
  }: Readonly<{ count: number; catalogBytes: number; capped: boolean }>,
) {
  const { encoded } = page;
  if (Buffer.byteLength(encoded, 'utf8') > sync.settings.max_inline_payload_bytes)
    throw new IntegrationError(
      'payload_too_large',
      'Integration page exceeds the configured payload limit',
    );
  await sync.db.transaction().execute(async (trx) => {
    await sync.fence(trx);
    await insertImportArtifact(trx, {
      id: randomUUID(),
      sync_run_id: sync.run.id,
      connection_id: sync.run.connection_id,
      workspace_id: sync.run.workspace_id,
      provider: PROVIDER,
      dataset: DATASET,
      query_snapshot: JSON.stringify({
        page_token: page.pageToken,
        next_page_token: page.nextPageToken,
      }),
      payload_hash: createHash('sha256').update(encoded).digest('hex'),
      fetched_at: new Date(),
      row_count: count,
      payload: encoded,
      extract_metadata: JSON.stringify({ capped, catalog_bytes: catalogBytes }),
      created_at: new Date(),
    });
  });
  sync.committed();
}

type Fetched = Readonly<{ products: number; catalogBytes: number; runBytes: number }>;

const reachesLimit = (fetched: Fetched) =>
  fetched.products >= productLimit() ||
  fetched.catalogBytes >= limits.max_catalog_bytes ||
  fetched.runBytes >= limits.max_run_bytes;

const catalogSize = (payload: unknown) =>
  merchantProducts(payload).products.reduce(
    (sum, product) => sum + Buffer.byteLength(JSON.stringify(feedEntry(product)), 'utf8'),
    0,
  );

async function fetchProducts(sync: MerchantSync) {
  const pages = await runArtifacts(sync)
    .select([
      'query_snapshot',
      'row_count',
      sql<number>`octet_length(payload::text)`.as('payload_bytes'),
      sql<number>`coalesce((extract_metadata->>'catalog_bytes')::int, octet_length(payload::text))`.as(
        'catalog_bytes',
      ),
    ])
    .execute();
  let fetched: Fetched = {
    products: pages.reduce((sum, page) => sum + page.row_count, 0),
    catalogBytes: pages.reduce((sum, page) => sum + page.catalog_bytes, 0),
    runBytes: pages.reduce((sum, page) => sum + page.payload_bytes, 0),
  };
  const last = pages.at(-1);
  let pageToken = last ? cursorSchema.parse(last.query_snapshot).next_page_token : '';
  if (last && !pageToken) return;
  for (let page = pages.length; page < sync.settings.sync_max_pages; page += 1) {
    sync.signal.throwIfAborted();
    if (reachesLimit(fetched)) return;
    const response = await fetchPage(sync, pageToken);
    sync.signal.throwIfAborted();
    const encoded = JSON.stringify(response.payload);
    const { nextPageToken } = response;
    const count = merchantPageSize(response.payload);
    const catalogBytes = catalogSize(response.payload);
    fetched = {
      products: fetched.products + count,
      catalogBytes: fetched.catalogBytes + catalogBytes,
      runBytes: fetched.runBytes + Buffer.byteLength(encoded, 'utf8'),
    };
    const capped =
      fetched.products > productLimit() || (nextPageToken !== '' && reachesLimit(fetched));
    await persistPage(sync, { pageToken, nextPageToken, encoded }, { count, catalogBytes, capped });
    pageToken = nextPageToken;
    if (!pageToken) return;
  }
  throw new IntegrationError(
    'provider_api_error',
    'Integration paging exceeded its configured bound',
  );
}

type PageArtifact = { id: string; fetched_at: Date };

async function eachPage(
  sync: MerchantSync,
  visit: (products: readonly MerchantProduct[], artifact: PageArtifact) => Promise<void> | void,
) {
  const artifacts = await runArtifacts(sync).select(['id', 'fetched_at']).execute();
  let left = productLimit();
  for (const artifact of artifacts) {
    if (left <= 0) return;
    const row = await sync.db // NOSONAR
      .selectFrom('integration_import_artifacts')
      .select('payload')
      .where('workspace_id', '=', sync.run.workspace_id)
      .where('id', '=', artifact.id)
      .executeTakeFirstOrThrow();
    const products = merchantProducts(row.payload).products.slice(0, left);
    left -= products.length;
    await visit(products, artifact); // NOSONAR
  }
}

async function catalogContent(sync: MerchantSync) {
  const entries: string[] = [];
  const firstRow = new Map<string, number>();
  const rowOf = new Map<string, number>();
  await eachPage(sync, (products) => {
    for (const product of products) {
      entries.push(JSON.stringify(feedEntry(product)));
      const group = feedGroupKey(product, entries.length);
      if (!firstRow.has(group)) firstRow.set(group, entries.length);
      rowOf.set(product.name, firstRow.get(group) ?? entries.length);
    }
  });
  return { content: entries.length ? `{"products":[${entries.join(',')}]}` : null, rowOf };
}

async function importCatalog(sync: MerchantSync) {
  const { content, rowOf } = await catalogContent(sync);
  if (content === null) return new Map<string, string>();
  const scope = { workspaceId: sync.run.workspace_id, projectId: sync.run.project_id };
  const staged = await stageStoreSync(sync.db, scope, {
    format: 'merchant_center',
    content,
    label: merchantCatalogLabel(sync.run.property_ref),
  });
  if (!staged.result) {
    const read = await readImport(sync.db, scope, staged.import_id);
    await inTransaction(sync.db, async (trx) => {
      await sync.fence(trx);
      sync.signal.throwIfAborted();
      await applyImport(trx, scope, read, []);
    });
  }
  const observed = await sync.db
    .selectFrom('commerce_product_observations')
    .select(['csv_row_number', 'product_id'])
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('csv_import_id', '=', staged.import_id)
    .execute();
  const productOfRow = new Map(observed.map((row) => [row.csv_row_number, row.product_id]));
  const products = new Map<string, string>();
  for (const [name, row] of rowOf) {
    const productId = productOfRow.get(row);
    if (productId) products.set(name, productId);
  }
  return products;
}

function statusRow(
  run: MerchantRun,
  product: MerchantProduct,
  { artifact, productId }: { artifact: PageArtifact; productId: string | undefined },
): Insertable<MerchantCenterProductStatuses> {
  const { destinationStatuses, itemLevelIssues } = product.productStatus;
  return {
    id: randomUUID(),
    workspace_id: run.workspace_id,
    project_id: run.project_id,
    sync_run_id: run.id,
    source_artifact_id: artifact.id,
    product_id: productId ?? null,
    account_ref: run.property_ref,
    merchant_product_name: product.name,
    offer_id: product.offerId,
    destinations: JSON.stringify(destinationStatuses),
    issues: JSON.stringify(itemLevelIssues),
    issue_count: itemLevelIssues.length,
    importer_version: integrationPolicy.merchant_center_importer_version,
    observed_at: artifact.fetched_at,
    created_at: new Date(),
  };
}

async function writeStatuses(sync: MerchantSync, products: ReadonlyMap<string, string>) {
  await eachPage(sync, async (page, artifact) => {
    const rows = page
      .filter((product) => storableName(product.name))
      .map((product) =>
        statusRow(sync.run, product, { artifact, productId: products.get(product.name) }),
      );
    for (let index = 0; index < rows.length; index += STATUS_INSERT_BATCH) {
      sync.signal.throwIfAborted();
      await insertStatuses(sync, rows.slice(index, index + STATUS_INSERT_BATCH)); // NOSONAR
    }
  });
}

function insertStatuses(sync: MerchantSync, batch: Insertable<MerchantCenterProductStatuses>[]) {
  return sync.db.transaction().execute(async (trx) => {
    await sync.fence(trx);
    await trx
      .insertInto('merchant_center_product_statuses')
      .values(batch)
      .onConflict((conflict) =>
        conflict.columns(['sync_run_id', 'merchant_product_name']).doNothing(),
      )
      .execute();
  });
}

export async function syncMerchantCenter(sync: MerchantSync): Promise<void> {
  await fetchProducts(sync);
  sync.signal.throwIfAborted();
  const products = await importCatalog(sync);
  sync.signal.throwIfAborted();
  await writeStatuses(sync, products);
}
