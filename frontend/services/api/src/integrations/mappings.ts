import { sql } from 'kysely';

import { fullCatalogs } from '../commerce/catalog-full.ts';
import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { notFound } from '../errors.ts';
import { projectLive } from '../projects/live.ts';
import { codes, integrationPolicy } from './config.ts';

async function partialCatalogs(db: Database, workspaceId: string, connectionId: string) {
  const latest = db
    .selectFrom('integration_sync_runs')
    .distinctOn('mapping_id')
    .select(['id', 'workspace_id', 'mapping_id'])
    .where('workspace_id', '=', workspaceId)
    .where('connection_id', '=', connectionId)
    .where('status', '=', 'succeeded')
    .where('completed_at', 'is not', null)
    .orderBy('mapping_id')
    .orderBy('completed_at', 'desc')
    .orderBy('id');
  const rows = await db
    .selectFrom(latest.as('run'))
    .innerJoin('integration_import_artifacts as page', (join) =>
      join
        .onRef('page.sync_run_id', '=', 'run.id')
        .onRef('page.workspace_id', '=', 'run.workspace_id'),
    )
    .select('run.mapping_id')
    .select((eb) => eb.fn.sum<string>('page.row_count').as('products_read'))
    .where('page.provider', 'in', integrationPolicy.snapshot_providers)
    .groupBy('run.mapping_id')
    .having(sql<boolean>`bool_or(page.extract_metadata->>'capped' = 'true')`)
    .execute();
  return new Map(rows.map((row) => [row.mapping_id, { products_read: Number(row.products_read) }]));
}

async function latestSyncs(db: Database, workspaceId: string, connectionId: string) {
  const rows = await db
    .selectFrom('integration_sync_runs')
    .distinctOn('mapping_id')
    .select(['mapping_id', 'id', 'status'])
    .where('workspace_id', '=', workspaceId)
    .where('connection_id', '=', connectionId)
    .where('sync_kind', '!=', codes.SYNC_KIND_BACKFILL)
    .orderBy('mapping_id')
    .orderBy((eb) => eb('status', 'in', policy.task_queue.active), 'desc')
    .orderBy('resync_seq', 'desc')
    .execute();
  return new Map(rows.map(({ mapping_id, ...run }) => [mapping_id, run]));
}

export async function listMappings(db: Database, workspaceId: string, connectionId: string) {
  const connection = await db
    .selectFrom('integration_connections')
    .select('id')
    .where('id', '=', connectionId)
    .where('workspace_id', '=', workspaceId)
    .executeTakeFirst();
  if (connection === undefined) throw notFound('Integration connection');
  const [partial, latest, full] = await Promise.all([
    partialCatalogs(db, workspaceId, connectionId),
    latestSyncs(db, workspaceId, connectionId),
    fullCatalogs(db, workspaceId, connectionId),
  ]);
  const rows = await db
    .selectFrom('integration_property_mappings')
    .select([
      'id',
      'workspace_id',
      'connection_id',
      'provider',
      'property_ref',
      'project_id',
      'status',
      'created_at',
      'updated_at',
      'reporting_timezone',
      'currency_code',
    ])
    .where('workspace_id', '=', workspaceId)
    .where('connection_id', '=', connectionId)
    .where(projectLive('integration_property_mappings.project_id'))
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute();
  return rows.map((row) => ({
    ...row,
    created_at: row.created_at.toISOString(),
    updated_at: row.updated_at.toISOString(),
    partial_catalog: partial.get(row.id) ?? null,
    catalog_full: full.get(row.id) ?? null,
    latest_sync: latest.get(row.id) ?? null,
  }));
}
