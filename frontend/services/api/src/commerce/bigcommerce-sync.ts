import {
  catalogStoreSyncSchema,
  type CatalogStoreSync,
} from '@citeladder/contracts/commerce-suite';
import { z } from 'zod';

import { inTransaction, type Database } from '../db/database.ts';
import { jsonObjects } from '../db/json.ts';
import {
  bigCommerceIO,
  fetchBigCommerceCatalog,
  type BigCommerceIO,
} from '../integrations/bigcommerce.ts';
import { IntegrationError } from '../integrations/client.ts';
import { bigCommerceCredential, storeRefusal } from '../integrations/catalog-connections.ts';
import { linkCatalogStore, refuseStoreOwnedElsewhere } from '../integrations/grants.ts';
import { policy } from '../config.ts';
import { CATEGORIES_FULL, refusedForSpace } from './catalog-full.ts';
import { writeCatalog } from './catalog-store.ts';
import { applyImport, readImport, refuseStoreSync, resultOf, stageStoreSync } from './import.ts';
import type { CommerceScope } from './reads.ts';

const FORMAT = 'bigcommerce';
const excludedSchema = z.array(z.string());
const syncStatus = catalogStoreSyncSchema.shape.sync.unwrap().shape.status.catch('queued');

async function projectOrigin(db: Database, scope: CommerceScope): Promise<string> {
  const project = await db
    .selectFrom('projects')
    .select('website_url')
    .where('workspace_id', '=', scope.workspaceId)
    .where('id', '=', scope.projectId)
    .executeTakeFirst();
  try {
    return project?.website_url ? new URL(project.website_url).origin : '';
  } catch {
    return '';
  }
}

function storeImports(db: Database, scope: CommerceScope, storeHash: string) {
  return db
    .selectFrom('commerce_csv_imports')
    .selectAll()
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('source_format', '=', FORMAT)
    .where('source_ref', '=', storeHash)
    .where('applied_at', 'is not', null)
    .orderBy('applied_at', 'desc')
    .limit(1);
}

const undated = (content: string) =>
  content.replace(/^\{"fetched_at":"[^"]*",/u, '{').replaceAll('\n', '');

async function currentStoreImport(
  db: Database,
  scope: CommerceScope,
  store: { storeHash: string; content: string },
) {
  const latest = await db
    .selectFrom('commerce_csv_imports')
    .select(['id', 'source_format', 'source_ref', 'importer_version', 'raw_payload'])
    .select(refusedForSpace.as('refused_for_space'))
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('applied_at', 'is not', null)
    .orderBy('applied_at', 'desc')
    .limit(1)
    .executeTakeFirst();
  const same =
    latest?.source_format === FORMAT &&
    !latest.refused_for_space &&
    latest.source_ref === store.storeHash &&
    latest.importer_version === policy.commerce.importer_version &&
    undated(latest.raw_payload) === undated(store.content);
  return same ? latest : null;
}

async function fetchCatalog(
  db: Database,
  input: { scope: CommerceScope; connectionId: string; io: BigCommerceIO },
) {
  const credential = await bigCommerceCredential(db, {
    workspaceId: input.scope.workspaceId,
    connectionId: input.connectionId,
  });
  const content = await fetchBigCommerceCatalog(
    { credential, fallbackUrl: await projectOrigin(db, input.scope) },
    input.io,
  );
  return { storeHash: credential.storeHash, content };
}

export async function readBigCommerce(
  db: Database,
  scope: CommerceScope,
  { connectionId, io = bigCommerceIO }: Readonly<{ connectionId: string; io?: BigCommerceIO }>,
) {
  const credential = await bigCommerceCredential(db, {
    workspaceId: scope.workspaceId,
    connectionId,
  }).catch(storeRefusal);
  await refuseStoreOwnedElsewhere(db, scope, credential.storeHash);
  const { content } = await fetchCatalog(db, { scope, connectionId, io }).catch(storeRefusal);
  return { format: FORMAT, content, label: credential.storeHash } as const;
}

async function linkImportedStore(trx: Database, scope: CommerceScope, importId: string) {
  const row = await trx
    .selectFrom('commerce_csv_imports')
    .select(['source_format', 'source_ref'])
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('id', '=', importId)
    .executeTakeFirst();
  if (row?.source_format === FORMAT) await linkCatalogStore(trx, scope, row.source_ref);
}

const lostOwnerRace = (error: unknown) =>
  String(error).includes('ix_integration_property_mappings_active_owner');

export async function applyCatalogImport(
  db: Database,
  scope: CommerceScope,
  input: Readonly<{ importId: string; excluded: readonly string[] }>,
) {
  const read = await readImport(db, scope, input.importId);
  const attempt = () =>
    writeCatalog(db, scope, async (trx) => {
      await linkImportedStore(trx, scope, input.importId);
      return applyImport(trx, scope, read, input.excluded);
    });
  return attempt().catch((error: unknown) => {
    if (lostOwnerRace(error)) return attempt();
    throw error;
  });
}

function lockLiveMapping(trx: Database, run: SyncRun) {
  return trx
    .selectFrom('integration_property_mappings as mapping')
    .innerJoin('integration_connections as connection', (join) =>
      join
        .onRef('connection.id', '=', 'mapping.connection_id')
        .onRef('connection.workspace_id', '=', 'mapping.workspace_id'),
    )
    .innerJoin('integration_oauth_grants as grant', (join) =>
      join
        .onRef('grant.id', '=', 'connection.grant_id')
        .onRef('grant.workspace_id', '=', 'connection.workspace_id'),
    )
    .select('mapping.id')
    .where('mapping.id', '=', run.mapping_id)
    .where('mapping.workspace_id', '=', run.workspace_id)
    .where('mapping.status', '=', 'active')
    .where('grant.status', '=', 'connected')
    .forShare()
    .executeTakeFirst();
}

type SyncRun = Readonly<{
  workspace_id: string;
  project_id: string;
  connection_id: string;
  mapping_id: string;
}>;

export async function syncBigCommerceCatalog(
  db: Database,
  run: SyncRun,
  {
    signal,
    held,
    io = bigCommerceIO,
  }: Readonly<{
    signal: AbortSignal;
    held: (trx: Database) => Promise<unknown>;
    io?: BigCommerceIO;
  }>,
) {
  const scope = { workspaceId: run.workspace_id, projectId: run.project_id };
  const { storeHash, content: fetched } = await fetchCatalog(db, {
    scope,
    connectionId: run.connection_id,
    io,
  });
  const content = await fetched.read();
  const current = await currentStoreImport(db, scope, { storeHash, content });
  const staged = current
    ? { import_id: current.id }
    : await stageStoreSync(db, scope, { format: FORMAT, content, label: storeHash });
  const previous = await storeImports(db, scope, storeHash).executeTakeFirst();
  const read = await readImport(db, scope, staged.import_id);
  signal.throwIfAborted();
  return inTransaction(db, async (trx) => {
    if (!(await held(trx)))
      throw new IntegrationError('provider_api_error', 'Integration sync lease was lost');
    if (!(await lockLiveMapping(trx, run)))
      throw new IntegrationError('unmapped_property', 'The store was disconnected during the sync');
    signal.throwIfAborted();
    return applyImport(
      trx,
      scope,
      read,
      excludedSchema.parse(previous?.excluded_categories ?? []),
    ).catch(refuseStoreSync);
  });
}

function withoutCategories(outcomes: unknown) {
  const rows = jsonObjects(outcomes, 'commerce_csv_imports.row_outcomes');
  const products = rows.filter((row) => row.error_code === CATEGORIES_FULL).length;
  return products ? { products_without_categories: products } : {};
}

export async function catalogStoreSync(
  db: Database,
  scope: CommerceScope,
): Promise<CatalogStoreSync | null> {
  const mapping = await db
    .selectFrom('integration_property_mappings')
    .select(['id', 'connection_id', 'property_ref'])
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('provider', '=', FORMAT)
    .where('status', '=', 'active')
    .executeTakeFirst();
  if (!mapping) return null;
  const [sync, last] = await Promise.all([
    db
      .selectFrom('integration_sync_runs')
      .select(['id', 'status', 'error_code', 'created_at', 'completed_at'])
      .where('workspace_id', '=', scope.workspaceId)
      .where('mapping_id', '=', mapping.id)
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst(),
    storeImports(db, scope, mapping.property_ref).executeTakeFirst(),
  ]);
  return {
    connection_id: mapping.connection_id,
    store_hash: mapping.property_ref,
    sync: sync
      ? {
          id: sync.id,
          status: syncStatus.parse(sync.status),
          error_code: sync.error_code,
          created_at: sync.created_at.toISOString(),
          completed_at: sync.completed_at?.toISOString() ?? null,
        }
      : null,
    last_import: last?.applied_at
      ? {
          ...resultOf(last),
          applied_at: last.applied_at.toISOString(),
          ...withoutCategories(last.row_outcomes),
        }
      : null,
  };
}
