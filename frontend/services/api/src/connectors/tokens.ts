import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'kysely';
import { z } from 'zod';
import {
  agentConnectors,
  connectorById,
  type ConnectorConfig,
} from '../config/agent-connectors.ts';
import { resolveSettingSpec } from '../config/settings.ts';
import type { Database } from '../db/database.ts';
import { integrationSecrets } from '../integrations/config.ts';
import { connectorJson, ConnectorError, outageCode, type ConnectorFetch } from './http.ts';
import type { CachedTool } from './tools.ts';

const tokenResponse = z.object({
  access_token: z.string().min(1),
  token_type: z.string().optional(),
  expires_in: z.number().positive().optional(),
  refresh_token: z.string().optional(),
  scope: z.string().optional(),
});
const tokenError = z.object({ error: z.string() });
const configured = z.string().min(1);
type StaticRegistration = Extract<ConnectorConfig['registration'], { kind: 'static' }>;

export function staticCredentials(registration: StaticRegistration) {
  const id = configured.safeParse(resolveSettingSpec(registration.client_id, process.env));
  const key = configured.safeParse(resolveSettingSpec(registration.client_secret, process.env));
  if (!id.success || !key.success)
    throw new ConnectorError('connector_sign_in_failed', 'Connector client is not configured');
  return { id: id.data, secret: key.data };
}

export type ConnectorClient = Readonly<{
  connector_id: string;
  client_id: string;
  client_secret_encrypted: string;
  token_endpoint: string;
  revocation_endpoint: string | null;
  resource: string;
}>;
export type TokenBundle = Readonly<{
  accessToken: string;
  refreshToken: string | null;
  expiresAt: Date | null;
  scopes: string[];
}>;

const cipher = () => integrationSecrets().cipher;

function decrypt(value: string) {
  try {
    return cipher().decrypt(value);
  } catch {
    throw new ConnectorError('connector_reauth', 'Connector credential needs reconnection');
  }
}

function clientConnector(client: ConnectorClient) {
  const connector = connectorById(client.connector_id);
  if (!connector) throw new ConnectorError('connector_not_enabled');
  return connector;
}

function clientFields(client: ConnectorClient) {
  const { registration } = clientConnector(client);
  if (registration.kind === 'static')
    return { client_id: client.client_id, client_secret: staticCredentials(registration).secret };
  return {
    client_id: client.client_id,
    ...(client.client_secret_encrypted
      ? { client_secret: decrypt(client.client_secret_encrypted) }
      : {}),
  };
}

export async function requestTokens(
  io: ConnectorFetch,
  client: ConnectorClient,
  grant: Record<string, string>,
): Promise<TokenBundle> {
  const connector = clientConnector(client);
  const { status, body } = await connectorJson(io, {
    connector,
    url: client.token_endpoint,
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      ...grant,
      ...clientFields(client),
      resource: client.resource,
    }).toString(),
  });
  const parsed = tokenResponse.safeParse(body);
  if (status === 200 && parsed.success) {
    if (
      parsed.data.token_type &&
      !connector.token_types.includes(parsed.data.token_type.toLowerCase())
    )
      throw new ConnectorError('connector_protocol', 'Unsupported token type');
    return {
      accessToken: parsed.data.access_token,
      refreshToken: parsed.data.refresh_token ?? null,
      expiresAt: parsed.data.expires_in
        ? new Date(Date.now() + parsed.data.expires_in * 1000)
        : null,
      scopes: parsed.data.scope?.split(' ').filter(Boolean) ?? [],
    };
  }
  if (tokenError.safeParse(body).data?.error === 'invalid_grant')
    throw new ConnectorError('connector_reauth', 'The connector refused the grant');
  throw new ConnectorError(
    outageCode(status) ?? 'connector_unavailable',
    `Token endpoint answered ${status}`,
  );
}

export async function revokeTokens(
  io: ConnectorFetch,
  client: ConnectorClient,
  tokens: readonly { token: string; hint: 'access_token' | 'refresh_token' }[],
) {
  const url = client.revocation_endpoint;
  if (!url) return false;
  const sent = await Promise.all(
    tokens.map(({ token, hint }) =>
      connectorJson(io, {
        connector: clientConnector(client),
        url,
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          token,
          token_type_hint: hint,
          ...clientFields(client),
        }).toString(),
      }).then(({ status }) => status === 200),
    ),
  );
  return sent.every(Boolean);
}

export const encryptToken = (value: string) => cipher().encrypt(value);

export type GrantRef = Readonly<{ grantId: string; workspaceId: string }>;
export type Credential = Readonly<{ token: string; revision: number }>;

function claimRefresh(db: Database, ref: GrantRef, rejected: string | undefined) {
  return db.transaction().execute(async (trx) => {
    const grant = await trx
      .selectFrom('agent_connector_grants')
      .selectAll()
      .where('id', '=', ref.grantId)
      .where('workspace_id', '=', ref.workspaceId)
      .forUpdate()
      .executeTakeFirst();
    if (grant?.status !== 'connected')
      throw new ConnectorError('connector_reauth', 'Connect this connector again');
    const cutoff = Date.now() + agentConnectors.token_refresh_skew_seconds * 1000;
    if (grant.token_expires_at === null || grant.token_expires_at.getTime() > cutoff) {
      const token = decrypt(grant.access_token_encrypted);
      if (token !== rejected)
        return { kind: 'token' as const, token, revision: grant.token_revision };
    }
    if (grant.refresh_claim_expires_at && grant.refresh_claim_expires_at.getTime() > Date.now())
      return { kind: 'busy' as const };
    if (!grant.refresh_token_encrypted)
      return { kind: 'reauth' as const, revision: grant.token_revision };
    const claimId = randomUUID();
    await trx
      .updateTable('agent_connector_grants')
      .set({
        refresh_claim_id: claimId,
        refresh_claim_expires_at: new Date(
          Date.now() + agentConnectors.token_refresh_claim_seconds * 1000,
        ),
      })
      .where('id', '=', ref.grantId)
      .where('workspace_id', '=', ref.workspaceId)
      .execute();
    const client = await trx
      .selectFrom('agent_connector_clients')
      .selectAll()
      .where('id', '=', grant.client_ref)
      .executeTakeFirstOrThrow();
    return {
      kind: 'claimed' as const,
      claimId,
      revision: grant.token_revision,
      refresh: decrypt(grant.refresh_token_encrypted),
      client,
    };
  });
}

export function markReauth(db: Database, ref: GrantRef & { revision: number; claimId?: string }) {
  return db
    .updateTable('agent_connector_grants')
    .set({ status: 'needs_reauth', refresh_claim_id: null, refresh_claim_expires_at: null })
    .where('id', '=', ref.grantId)
    .where('workspace_id', '=', ref.workspaceId)
    .where('token_revision', '=', ref.revision)
    .$if(ref.claimId !== undefined, (query) =>
      query.where('refresh_claim_id', '=', ref.claimId ?? null),
    )
    .execute();
}

type Claim = Extract<Awaited<ReturnType<typeof claimRefresh>>, { kind: 'claimed' }>;

async function rotate(
  db: Database,
  { io, ref, claim }: { io: ConnectorFetch; ref: GrantRef; claim: Claim },
) {
  let tokens: TokenBundle;
  try {
    tokens = await requestTokens(io, claim.client, {
      grant_type: 'refresh_token',
      refresh_token: claim.refresh,
    });
  } catch (error) {
    if (error instanceof ConnectorError && error.code === 'connector_reauth')
      await markReauth(db, { ...ref, revision: claim.revision, claimId: claim.claimId });
    else
      await db
        .updateTable('agent_connector_grants')
        .set({ refresh_claim_id: null, refresh_claim_expires_at: null })
        .where('id', '=', ref.grantId)
        .where('workspace_id', '=', ref.workspaceId)
        .where('refresh_claim_id', '=', claim.claimId)
        .execute();
    throw error;
  }
  const now = new Date();
  const updated = await db
    .updateTable('agent_connector_grants')
    .set({
      access_token_encrypted: encryptToken(tokens.accessToken),
      refresh_token_encrypted: encryptToken(tokens.refreshToken ?? claim.refresh),
      token_expires_at: tokens.expiresAt,
      token_revision: claim.revision + 1,
      refresh_claim_id: null,
      refresh_claim_expires_at: null,
      updated_at: now,
    })
    .where('id', '=', ref.grantId)
    .where('workspace_id', '=', ref.workspaceId)
    .where('refresh_claim_id', '=', claim.claimId)
    .where('token_revision', '=', claim.revision)
    .where('status', '=', 'connected')
    .returning('id')
    .executeTakeFirst();
  if (updated) return { token: tokens.accessToken, revision: claim.revision + 1 };
  await revokeTokens(io, claim.client, [
    ...(tokens.refreshToken
      ? [{ token: tokens.refreshToken, hint: 'refresh_token' as const }]
      : []),
    { token: tokens.accessToken, hint: 'access_token' as const },
  ]).catch(() => false);
  return null;
}

export async function grantToken(
  db: Database,
  input: GrantRef & { io: ConnectorFetch; rejected?: string },
): Promise<Credential> {
  const deadline = Date.now() + agentConnectors.token_refresh_wait_ms;
  while (Date.now() <= deadline) {
    const claimed = await claimRefresh(db, input, input.rejected); // NOSONAR
    if (claimed.kind === 'token') return { token: claimed.token, revision: claimed.revision };
    if (claimed.kind === 'reauth') {
      await markReauth(db, { ...input, revision: claimed.revision });
      throw new ConnectorError('connector_reauth', 'Connect this connector again');
    }
    if (claimed.kind === 'claimed') {
      const rotated = await rotate(db, { io: input.io, ref: input, claim: claimed }); // NOSONAR
      if (rotated !== null) return rotated;
    } else await sleep(agentConnectors.token_refresh_poll_ms); // NOSONAR
  }
  throw new ConnectorError('connector_unavailable', 'Connector token refresh is busy');
}

type Member = Readonly<{ workspaceId: string; userId: string }>;

export async function saveGrant(
  db: Database,
  input: Readonly<{
    member: Member;
    connectorId: string;
    clientRef: string;
    tokens: TokenBundle;
    tools: CachedTool[] | null;
  }>,
) {
  const { member, tokens, tools } = input;
  const now = new Date();
  await db
    .insertInto('agent_connector_grants')
    .values({
      id: randomUUID(),
      workspace_id: member.workspaceId,
      user_id: member.userId,
      connector_id: input.connectorId,
      client_ref: input.clientRef,
      status: 'connected',
      access_token_encrypted: encryptToken(tokens.accessToken),
      refresh_token_encrypted: tokens.refreshToken ? encryptToken(tokens.refreshToken) : '',
      token_expires_at: tokens.expiresAt,
      token_revision: 1,
      refresh_claim_id: null,
      refresh_claim_expires_at: null,
      granted_scopes: JSON.stringify(tokens.scopes),
      tools: JSON.stringify(tools ?? []),
      tools_fetched_at: tools ? now : null,
      created_at: now,
      updated_at: now,
    })
    .onConflict((conflict) =>
      conflict.columns(['workspace_id', 'user_id', 'connector_id']).doUpdateSet((eb) => ({
        client_ref: eb.ref('excluded.client_ref'),
        status: 'connected',
        access_token_encrypted: eb.ref('excluded.access_token_encrypted'),
        refresh_token_encrypted: eb.ref('excluded.refresh_token_encrypted'),
        token_expires_at: eb.ref('excluded.token_expires_at'),
        token_revision: sql<number>`agent_connector_grants.token_revision + 1`,
        refresh_claim_id: null,
        refresh_claim_expires_at: null,
        granted_scopes: eb.ref('excluded.granted_scopes'),
        tools: eb.ref('excluded.tools'),
        tools_fetched_at: eb.ref('excluded.tools_fetched_at'),
        updated_at: now,
      })),
    )
    .execute();
}

export function removeGrant(db: Database, input: Member & { connectorId: string }) {
  return db
    .deleteFrom('agent_connector_grants')
    .where('workspace_id', '=', input.workspaceId)
    .where('user_id', '=', input.userId)
    .where('connector_id', '=', input.connectorId)
    .returning(['client_ref', 'access_token_encrypted', 'refresh_token_encrypted'])
    .executeTakeFirst();
}

export function storeToolList(
  db: Database,
  input: GrantRef & { revision: number; tools: CachedTool[] },
) {
  return db
    .updateTable('agent_connector_grants')
    .set({ tools: JSON.stringify(input.tools), tools_fetched_at: new Date() })
    .where('id', '=', input.grantId)
    .where('workspace_id', '=', input.workspaceId)
    .where('token_revision', '=', input.revision)
    .execute();
}
