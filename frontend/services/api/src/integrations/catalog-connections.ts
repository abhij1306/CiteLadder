import type { Database } from '../db/database.ts';
import { ApiError, notFound } from '../errors.ts';
import {
  bigCommerceIO,
  verifyBigCommerceStore,
  type BigCommerceCredential,
  type BigCommerceIO,
} from './bigcommerce.ts';
import { IntegrationError } from './client.ts';
import { integrationSecrets } from './config.ts';
import { saveTokenConnection } from './oauth.ts';

const BIGCOMMERCE_TRANSPORT = 'bigcommerce_token';
const PROVIDER = 'bigcommerce';

export function storeRefusal(error: unknown): never {
  if (!(error instanceof IntegrationError)) throw error;
  if (error.code === 'grant_auth_failed' || error.code === 'store_not_found')
    throw new ApiError(422, error.message, { code: 'grant_auth_failed' });
  if (error.httpStatus === 429) throw new ApiError(429, error.message, { retryable: true });
  throw new ApiError(502, error.message, {
    code: 'commerce_store_unavailable',
    retryable: error.retryable,
  });
}

export async function connectBigCommerce(
  db: Database,
  input: Readonly<{ workspaceId: string; actorId: string; credential: BigCommerceCredential }>,
  io: BigCommerceIO = bigCommerceIO,
): Promise<string> {
  const { workspaceId, actorId, credential } = input;
  const { label } = await verifyBigCommerceStore(credential, io).catch(storeRefusal);
  const encrypted = integrationSecrets().cipher.encrypt(credential.token);
  try {
    return await saveTokenConnection(db, {
      workspaceId,
      actorId,
      transport: BIGCOMMERCE_TRANSPORT,
      provider: PROVIDER,
      accountRef: credential.storeHash,
      label,
      encrypted,
    });
  } catch (error) {
    if (String(error).includes('ix_integration_connections_store'))
      throw new ApiError(409, 'This store is already being connected', {
        code: 'mapping_active_owner_conflict',
      });
    throw error;
  }
}

export async function bigCommerceCredential(
  db: Database,
  input: Readonly<{ workspaceId: string; connectionId: string }>,
): Promise<BigCommerceCredential> {
  const row = await db
    .selectFrom('integration_connections as connection')
    .innerJoin('integration_oauth_grants as grant', (join) =>
      join
        .onRef('grant.id', '=', 'connection.grant_id')
        .onRef('grant.workspace_id', '=', 'connection.workspace_id'),
    )
    .select(['connection.account_ref', 'grant.status', 'grant.access_token_encrypted'])
    .where('connection.id', '=', input.connectionId)
    .where('connection.workspace_id', '=', input.workspaceId)
    .where('connection.provider', '=', PROVIDER)
    .executeTakeFirst();
  if (!row) throw notFound('Integration connection');
  const reconnect = () =>
    new IntegrationError('grant_auth_failed', 'Reconnect the BigCommerce store in Settings');
  if (row.status !== 'connected') throw reconnect();
  try {
    return {
      storeHash: row.account_ref,
      token: integrationSecrets().cipher.decrypt(row.access_token_encrypted),
    };
  } catch {
    throw reconnect();
  }
}
