import { createHash, randomUUID } from 'node:crypto';
import type { Insertable } from 'kysely';
import { z } from 'zod';

import { policy } from '../config.ts';
import { inTransaction, type Database } from '../db/database.ts';
import type { MerchantCenterProductStatuses } from '../generated/db-schema.ts';
import { applyImport, stageImport } from '../commerce/import.ts';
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
  page: { pageToken: string; nextPageToken: string; payload: Record<string, unknown> },
  fetched: number,
) {
  const encoded = JSON.stringify(page.payload);
  if (Buffer.byteLength(encoded, 'utf8') > sync.settings.max_inline_payload_bytes)
    throw new IntegrationError(
      'payload_too_large',
      'Integration page exceeds the configured payload limit',
    );
  const count = merchantPageSize(page.payload);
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
      extract_metadata: JSON.stringify({
        capped:
          fetched + count > productLimit() ||
          (page.nextPageToken !== '' && fetched + count >= productLimit()),
      }),
      created_at: new Date(),
    });
  });
  sync.committed();
  return count;
}

async function fetchProducts(sync: MerchantSync) {
  const pages = await runArtifacts(sync).select(['query_snapshot', 'row_count']).execute();
  let fetched = pages.reduce((sum, page) => sum + page.row_count, 0);
  const last = pages.at(-1);
  let pageToken = last ? cursorSchema.parse(last.query_snapshot).next_page_token : '';
  if (last && !pageToken) return;
  for (let page = pages.length; page < sync.settings.sync_max_pages; page += 1) {
    sync.signal.throwIfAborted();
    if (fetched >= productLimit()) return;
    const response = await fetchPage(sync, pageToken);
    sync.signal.throwIfAborted();
    fetched += await persistPage(sync, { ...response, pageToken }, fetched);
    pageToken = response.nextPageToken;
    if (!pageToken) return;
  }
  throw new IntegrationError(
    'provider_api_error',
    'Integration paging exceeded its configured bound',
  );
}

async function eachProduct(
  sync: MerchantSync,
  visit: (product: MerchantProduct, artifact: { id: string; fetched_at: Date }) => void,
) {
  const artifacts = await runArtifacts(sync).select(['id', 'fetched_at']).execute();
  let seen = 0;
  for (const artifact of artifacts) {
    const row = await sync.db // NOSONAR
      .selectFrom('integration_import_artifacts')
      .select('payload')
      .where('workspace_id', '=', sync.run.workspace_id)
      .where('id', '=', artifact.id)
      .executeTakeFirstOrThrow();
    for (const product of merchantProducts(row.payload).products) {
      if (seen >= productLimit()) return;
      seen += 1;
      visit(product, artifact);
    }
  }
}

async function importCatalog(sync: MerchantSync) {
  const entries: ReturnType<typeof feedEntry>[] = [];
  const firstRow = new Map<string, number>();
  const rowOf = new Map<string, number>();
  await eachProduct(sync, (product) => {
    entries.push(feedEntry(product));
    const group = feedGroupKey(product, entries.length);
    if (!firstRow.has(group)) firstRow.set(group, entries.length);
    rowOf.set(product.name, firstRow.get(group) ?? entries.length);
  });
  if (!entries.length) return new Map<string, string>();
  const scope = { workspaceId: sync.run.workspace_id, projectId: sync.run.project_id };
  const staged = await stageImport(sync.db, scope, {
    format: 'merchant_center',
    content: JSON.stringify({ products: entries }),
    label: `Merchant Center ${sync.run.property_ref}`,
  });
  if (!staged.result)
    await inTransaction(sync.db, async (trx) => {
      await sync.fence(trx);
      sync.signal.throwIfAborted();
      await applyImport(trx, scope, staged.import_id, []);
    });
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

async function writeStatuses(sync: MerchantSync, products: ReadonlyMap<string, string>) {
  const rows: Insertable<MerchantCenterProductStatuses>[] = [];
  await eachProduct(sync, (product, artifact) => {
    if (!storableName(product.name)) return;
    const { destinationStatuses, itemLevelIssues } = product.productStatus;
    rows.push({
      id: randomUUID(),
      workspace_id: sync.run.workspace_id,
      project_id: sync.run.project_id,
      sync_run_id: sync.run.id,
      source_artifact_id: artifact.id,
      product_id: products.get(product.name) ?? null,
      account_ref: sync.run.property_ref,
      merchant_product_name: product.name,
      offer_id: product.offerId,
      destinations: JSON.stringify(destinationStatuses),
      issues: JSON.stringify(itemLevelIssues),
      issue_count: itemLevelIssues.length,
      importer_version: integrationPolicy.merchant_center_importer_version,
      observed_at: artifact.fetched_at,
      created_at: new Date(),
    });
  });
  for (let index = 0; index < rows.length; index += STATUS_INSERT_BATCH) {
    sync.signal.throwIfAborted();
    await insertStatuses(sync, rows.slice(index, index + STATUS_INSERT_BATCH)); // NOSONAR
  }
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
