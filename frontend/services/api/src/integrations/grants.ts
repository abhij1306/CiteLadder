import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';

import { insightsRefresh } from '../config/ai-traffic.ts';
import type { Database } from '../db/database.ts';
import { ApiError, notFound } from '../errors.ts';
import { projectLive } from '../projects/live.ts';
import { enqueueCoalesced } from '../queue/enqueue.ts';
import { integrationSettings } from './config.ts';
import { recordIntegrationEvents, recordRetiredMappings } from './events.ts';
import { cancelRetiredRuns } from './sync.ts';

export async function disconnectConnection(
  db: Database,
  input: { workspaceId: string; connectionId: string },
): Promise<void> {
  const { workspaceId } = input;
  await db.transaction().execute(async (trx) => {
    const connection = await trx
      .selectFrom('integration_connections')
      .selectAll()
      .where('id', '=', input.connectionId)
      .where('workspace_id', '=', workspaceId)
      .forUpdate()
      .executeTakeFirst();
    if (!connection) throw notFound('Integration connection');
    const grant = await trx
      .selectFrom('integration_oauth_grants')
      .selectAll()
      .where('id', '=', connection.grant_id)
      .where('workspace_id', '=', workspaceId)
      .forUpdate()
      .executeTakeFirst();
    if (!grant) throw notFound('Integration connection');
    const now = new Date();
    if (grant.status !== 'pending_revocation' && grant.status !== 'revoked') {
      await trx
        .updateTable('integration_oauth_grants')
        .set({
          status: 'pending_revocation',
          token_revision: grant.token_revision + 1,
          refresh_claim_id: null,
          refresh_claim_expires_at: null,
          updated_at: now,
        })
        .where('id', '=', grant.id)
        .where('workspace_id', '=', workspaceId)
        .execute();
    }
    const retired = await trx
      .updateTable('integration_property_mappings')
      .set({ status: 'disabled', updated_at: now })
      .where('workspace_id', '=', workspaceId)
      .where('status', '=', 'active')
      .where('connection_id', 'in', (eb) =>
        eb
          .selectFrom('integration_connections')
          .select('id')
          .where('workspace_id', '=', workspaceId)
          .where('grant_id', '=', grant.id),
      )
      .returning(['id', 'project_id'])
      .execute();
    await cancelRetiredRuns(trx, {
      workspaceId,
      mappingIds: retired.map((row) => row.id),
      at: now,
    });
    for (const projectId of new Set(retired.map((row) => row.project_id)))
      await enqueueCoalesced(trx, { ...insightsRefresh, workspaceId, projectId }); // NOSONAR
    await recordIntegrationEvents(trx, [
      {
        workspaceId,
        connectionId: connection.id,
        grantId: grant.id,
        type: 'integration.disconnected',
        message: 'Integration disconnected',
        payload: { provider: connection.provider, retired_mappings: retired.length },
        at: now,
      },
    ]);
  });
}

export function pendingRevocations(db: Database, limit: number) {
  const retryBefore = new Date(Date.now() - integrationSettings().revocation_retry_seconds * 1000);
  return db
    .selectFrom('integration_oauth_grants')
    .select(['id', 'workspace_id'])
    .where('status', '=', 'pending_revocation')
    .where((eb) =>
      eb.or([eb('refresh_claim_id', 'is', null), eb('refresh_claim_expires_at', '<=', new Date())]),
    )
    .where(({ not, exists, selectFrom }) =>
      not(
        exists(
          selectFrom('integration_events')
            .select('integration_events.id')
            .whereRef('integration_events.grant_id', '=', 'integration_oauth_grants.id')
            .where('integration_events.event_type', '=', 'integration.revoke_failed')
            .where('integration_events.created_at', '>', retryBefore),
        ),
      ),
    )
    .orderBy('updated_at')
    .limit(limit)
    .execute();
}

export function claimRevocation(
  db: Database,
  input: { workspaceId: string; grantId: string; claimId: string },
) {
  return db.transaction().execute(async (trx) => {
    const row = await trx
      .selectFrom('integration_oauth_grants')
      .selectAll()
      .where('id', '=', input.grantId)
      .where('workspace_id', '=', input.workspaceId)
      .forUpdate()
      .executeTakeFirst();
    if (
      row?.status !== 'pending_revocation' ||
      (row.refresh_claim_expires_at &&
        new Date(row.refresh_claim_expires_at).getTime() > Date.now())
    )
      return null;
    await trx
      .updateTable('integration_oauth_grants')
      .set({
        refresh_claim_id: input.claimId,
        refresh_claim_expires_at: new Date(
          Date.now() + integrationSettings().token_refresh_claim_seconds * 1000,
        ),
      })
      .where('id', '=', input.grantId)
      .where('workspace_id', '=', input.workspaceId)
      .execute();
    return row;
  });
}

export function markGrantRevoked(
  db: Database,
  input: { workspaceId: string; grantId: string; claimId: string; tokenRevision: number },
): Promise<void> {
  return db.transaction().execute(async (trx) => {
    const updated = await trx
      .updateTable('integration_oauth_grants')
      .set({
        status: 'revoked',
        access_token_encrypted: '',
        refresh_token_encrypted: '',
        token_expires_at: null,
        refresh_claim_id: null,
        refresh_claim_expires_at: null,
        token_revision: input.tokenRevision + 1,
        updated_at: new Date(),
      })
      .where('id', '=', input.grantId)
      .where('workspace_id', '=', input.workspaceId)
      .where('refresh_claim_id', '=', input.claimId)
      .where('token_revision', '=', input.tokenRevision)
      .where('status', '=', 'pending_revocation')
      .returning('id')
      .executeTakeFirst();
    if (updated)
      await recordIntegrationEvents(trx, [
        {
          workspaceId: input.workspaceId,
          grantId: input.grantId,
          type: 'integration.revoked',
          message: 'Integration grant revoked',
        },
      ]);
  });
}

export function releaseRevocationClaim(
  db: Database,
  input: { workspaceId: string; grantId: string; claimId: string; errorCode: string },
): Promise<void> {
  return db.transaction().execute(async (trx) => {
    await trx
      .updateTable('integration_oauth_grants')
      .set({ refresh_claim_id: null, refresh_claim_expires_at: null, updated_at: new Date() })
      .where('id', '=', input.grantId)
      .where('workspace_id', '=', input.workspaceId)
      .where('refresh_claim_id', '=', input.claimId)
      .execute();
    await recordIntegrationEvents(trx, [
      {
        workspaceId: input.workspaceId,
        grantId: input.grantId,
        type: 'integration.revoke_failed',
        message: 'Integration grant revocation failed',
        payload: { error_code: input.errorCode },
      },
    ]);
  });
}

export async function markGrantNeedsReauth(
  trx: Database,
  input: { workspaceId: string; connectionId: string; at: Date },
): Promise<boolean> {
  const { grant_id: grantId } = await trx
    .selectFrom('integration_connections')
    .select('grant_id')
    .where('id', '=', input.connectionId)
    .where('workspace_id', '=', input.workspaceId)
    .forKeyShare()
    .executeTakeFirstOrThrow();
  const updated = await trx
    .updateTable('integration_oauth_grants')
    .set({ status: 'needs_reauth', updated_at: input.at })
    .where('id', '=', grantId)
    .where('workspace_id', '=', input.workspaceId)
    .where('status', '=', 'connected')
    .executeTakeFirst();
  return updated.numUpdatedRows > 0n;
}

type Scope = Readonly<{ workspaceId: string; projectId: string }>;

function activeStoreMapping(db: Database, workspaceId: string, storeHash: string) {
  return db
    .selectFrom('integration_property_mappings')
    .select(['id', 'project_id'])
    .where('workspace_id', '=', workspaceId)
    .where('provider', '=', 'bigcommerce')
    .where('property_ref', '=', storeHash)
    .where('status', '=', 'active')
    .where(projectLive('integration_property_mappings.project_id'));
}

export async function releaseDeletedProperty(
  trx: Database,
  workspaceId: string,
  property: { provider: string; ref: string },
) {
  const now = new Date();
  const released = await trx
    .updateTable('integration_property_mappings')
    .set({ status: 'disabled', updated_at: now })
    .where('workspace_id', '=', workspaceId)
    .where('provider', '=', property.provider)
    .where('property_ref', '=', property.ref)
    .where('status', '=', 'active')
    .where(sql<boolean>`not ${projectLive('integration_property_mappings.project_id')}`)
    .returning(['id', 'connection_id', 'provider', 'property_ref', 'project_id'])
    .execute();
  await cancelRetiredRuns(trx, {
    workspaceId,
    mappingIds: released.map((row) => row.id),
    at: now,
  });
  await recordRetiredMappings(trx, workspaceId, released, now);
}

const ownedElsewhere = () =>
  new ApiError(409, 'This BigCommerce store already syncs into another project', {
    code: 'mapping_active_owner_conflict',
  });

export async function refuseStoreOwnedElsewhere(db: Database, scope: Scope, storeHash: string) {
  const owner = await activeStoreMapping(db, scope.workspaceId, storeHash).executeTakeFirst();
  if (owner && owner.project_id !== scope.projectId) throw ownedElsewhere();
}

export async function linkCatalogStore(trx: Database, scope: Scope, storeHash: string) {
  const connection = await trx
    .selectFrom('integration_connections as connection')
    .innerJoin('integration_oauth_grants as grant', (join) =>
      join
        .onRef('grant.id', '=', 'connection.grant_id')
        .onRef('grant.workspace_id', '=', 'connection.workspace_id'),
    )
    .select(['connection.id', 'grant.status'])
    .where('connection.workspace_id', '=', scope.workspaceId)
    .where('connection.provider', '=', 'bigcommerce')
    .where('connection.account_ref', '=', storeHash)
    .forShare()
    .executeTakeFirst();
  if (!connection) return;
  if (connection.status !== 'connected')
    throw new ApiError(422, 'Reconnect the BigCommerce store in Settings', {
      code: 'grant_auth_failed',
    });
  await releaseDeletedProperty(trx, scope.workspaceId, { provider: 'bigcommerce', ref: storeHash });
  const owner = await activeStoreMapping(trx, scope.workspaceId, storeHash)
    .forUpdate()
    .executeTakeFirst();
  if (owner?.project_id === scope.projectId) return;
  if (owner) throw ownedElsewhere();
  const now = new Date();
  const retired = await trx
    .updateTable('integration_property_mappings')
    .set({ status: 'disabled', updated_at: now })
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('provider', '=', 'bigcommerce')
    .where('status', '=', 'active')
    .returning(['id', 'connection_id', 'provider', 'property_ref', 'project_id'])
    .execute();
  await cancelRetiredRuns(trx, {
    workspaceId: scope.workspaceId,
    mappingIds: retired.map((row) => row.id),
    at: now,
  });
  await recordRetiredMappings(trx, scope.workspaceId, retired, now);
  await trx
    .insertInto('integration_property_mappings')
    .values({
      id: randomUUID(),
      workspace_id: scope.workspaceId,
      connection_id: connection.id,
      provider: 'bigcommerce',
      property_ref: storeHash,
      project_id: scope.projectId,
      status: 'active',
      created_at: now,
      updated_at: now,
    })
    .execute();
}
