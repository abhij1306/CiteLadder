import { integrationConnectionListSchema } from '@citeladder/contracts/integrations';

import type { Database } from '../db/database.ts';
import { notFound } from '../errors.ts';
import { verifyBigCommerceStore } from './bigcommerce.ts';
import { bigCommerceCredential } from './catalog-connections.ts';
import { IntegrationClient, IntegrationError } from './client.ts';
import { integrationPolicy, OAUTH_PROVIDERS, type IntegrationProvider } from './config.ts';
import { recordIntegrationEvents } from './events.ts';
import { freshAccessToken } from './tokens.ts';

const oauthProviders: ReadonlySet<string> = new Set(OAUTH_PROVIDERS);

export function isOAuthProvider(provider: string): provider is IntegrationProvider {
  return oauthProviders.has(provider);
}

function connectionRows(db: Database, workspaceId: string) {
  return db
    .selectFrom('integration_connections as connection')
    .innerJoin('integration_oauth_grants as grant', (join) =>
      join
        .onRef('grant.id', '=', 'connection.grant_id')
        .onRef('grant.workspace_id', '=', 'connection.workspace_id'),
    )
    .select([
      'connection.id',
      'connection.workspace_id',
      'connection.grant_id',
      'connection.provider',
      'connection.label',
      'connection.account_ref',
      'grant.status as grant_status',
      'grant.granted_scopes',
      'connection.last_synced_at',
      'connection.created_at',
      'connection.updated_at',
    ])
    .where('connection.workspace_id', '=', workspaceId);
}

export async function listConnections(db: Database, workspaceId: string) {
  const rows = await connectionRows(db, workspaceId)
    .orderBy('connection.created_at', 'asc')
    .orderBy('connection.id', 'asc')
    .execute();
  return integrationConnectionListSchema.parse(
    rows.map((row) => ({
      ...row,
      granted_scopes: Array.isArray(row.granted_scopes)
        ? row.granted_scopes.filter((scope): scope is string => typeof scope === 'string')
        : [],
      last_synced_at: row.last_synced_at?.toISOString() ?? null,
      created_at: row.created_at.toISOString(),
      updated_at: row.updated_at.toISOString(),
    })),
  );
}

export async function readConnection(db: Database, workspaceId: string, connectionId: string) {
  const connection = (await listConnections(db, workspaceId)).find(
    (row) => row.id === connectionId,
  );
  if (!connection) throw notFound('Integration connection');
  return connection;
}

async function probe(
  db: Database,
  input: Readonly<{ workspaceId: string; connectionId: string }>,
  row: Readonly<{ provider: string; grant_id: string; account_ref: string }>,
) {
  if (!isOAuthProvider(row.provider)) {
    await verifyBigCommerceStore(await bigCommerceCredential(db, input));
    return;
  }
  const token = await freshAccessToken(db, row.grant_id, input.workspaceId);
  const properties = await new IntegrationClient().properties(row.provider, token);
  if (row.account_ref && !properties.some((property) => property.property_ref === row.account_ref))
    throw new IntegrationError(
      integrationPolicy.contracts.ERROR_PROPERTY_NOT_ACCESSIBLE,
      'The authorized account cannot access the selected property',
    );
}

export async function testConnection(
  db: Database,
  input: Readonly<{ workspaceId: string; connectionId: string }>,
) {
  const row = await connectionRows(db, input.workspaceId)
    .where('connection.id', '=', input.connectionId)
    .executeTakeFirst();
  if (!row) throw notFound('Integration connection');
  const testedAt = new Date();
  let status = 'ok';
  let errorCode = '';
  let detail = '';
  try {
    await probe(db, input, row);
  } catch (error) {
    status = 'failed';
    errorCode =
      error instanceof IntegrationError
        ? error.code
        : integrationPolicy.contracts.ERROR_PROVIDER_API;
    detail =
      error instanceof IntegrationError
        ? error.message.slice(0, 512)
        : 'Integration provider request failed';
  }
  await recordIntegrationEvents(db, [
    {
      workspaceId: input.workspaceId,
      connectionId: input.connectionId,
      grantId: row.grant_id,
      type: 'integration.tested',
      message: 'Integration connection tested',
      payload: { status, error_code: errorCode },
      at: testedAt,
    },
  ]);
  return {
    connection_id: input.connectionId,
    status,
    error_code: errorCode,
    detail,
    tested_at: testedAt.toISOString(),
  };
}
