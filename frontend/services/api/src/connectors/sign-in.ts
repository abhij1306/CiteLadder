import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { memberCan } from '../auth/workspace.ts';
import {
  agentConnectors,
  connectorById,
  type ConnectorConfig,
} from '../config/agent-connectors.ts';
import type { Database } from '../db/database.ts';
import { integrationSecrets } from '../integrations/config.ts';
import { discoverAuthorization, type Authorization } from './discovery.ts';
import { connectorEnabled } from './grants.ts';
import { connectorJson, ConnectorError, type ConnectorFetch } from './http.ts';
import { encryptToken, requestTokens, saveGrant, staticCredentials } from './tokens.ts';
import { fetchToolList } from './tools.ts';

const registration = z.object({
  client_id: z.string().min(1),
  client_secret: z.string().optional(),
});
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const secret = () => randomBytes(32).toString('base64url');

const scopeParam = ({ scopes }: ConnectorConfig) => (scopes ? { scope: scopes.join(' ') } : {});

function callbackUrl() {
  return `${integrationSecrets().frontendUrl}${agentConnectors.callback_path}`;
}

type Credentials = Readonly<{ id: string; secret: string | null }>;

async function registerDynamic(
  io: ConnectorFetch,
  {
    connector,
    auth,
    redirectUri,
  }: { connector: ConnectorConfig; auth: Authorization; redirectUri: string },
): Promise<Credentials> {
  if (!auth.registrationEndpoint)
    throw new ConnectorError('connector_sign_in_failed', 'The connector offers no registration');
  const { status, body } = await connectorJson(io, {
    connector,
    url: auth.registrationEndpoint,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: agentConnectors.client_name,
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      ...scopeParam(connector),
    }),
  });
  const parsed = registration.safeParse(body);
  if (status !== 201 && status !== 200) throw new ConnectorError('connector_sign_in_failed');
  if (!parsed.success) throw new ConnectorError('connector_protocol', 'Invalid registration');
  return { id: parsed.data.client_id, secret: parsed.data.client_secret ?? null };
}

async function registeredClient(
  db: Database,
  io: ConnectorFetch,
  { connector, auth }: { connector: ConnectorConfig; auth: Authorization },
) {
  const redirectUri = callbackUrl();
  const fixed =
    connector.registration.kind === 'static'
      ? { id: staticCredentials(connector.registration).id, secret: null }
      : null;
  const existing = await db
    .selectFrom('agent_connector_clients')
    .selectAll()
    .where('connector_id', '=', connector.id)
    .where('issuer', '=', auth.issuer)
    .where('redirect_uri', '=', redirectUri)
    .where('resource', '=', auth.resource)
    .where('authorization_endpoint', '=', auth.authorizationEndpoint)
    .where('token_endpoint', '=', auth.tokenEndpoint)
    .$if(fixed !== null, (query) => query.where('client_id', '=', fixed?.id ?? ''))
    .orderBy('created_at', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (existing) return existing;
  const credentials = fixed ?? (await registerDynamic(io, { connector, auth, redirectUri }));
  return db
    .insertInto('agent_connector_clients')
    .values({
      id: randomUUID(),
      connector_id: connector.id,
      issuer: auth.issuer,
      resource: auth.resource,
      authorization_endpoint: auth.authorizationEndpoint,
      token_endpoint: auth.tokenEndpoint,
      revocation_endpoint: auth.revocationEndpoint,
      redirect_uri: redirectUri,
      client_id: credentials.id,
      client_secret_encrypted: credentials.secret ? encryptToken(credentials.secret) : '',
      created_at: new Date(),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

function authorizeUrl(endpoint: string, params: Record<string, string | undefined>) {
  const url = new URL(endpoint);
  for (const [key, value] of Object.entries(params))
    if (value !== undefined) url.searchParams.set(key, value);
  return url.href;
}

export type SignInStart = Readonly<{
  workspaceId: string;
  userId: string;
  connectorId: string;
  returnTo: string | null;
  io: ConnectorFetch;
}>;

export async function startSignIn(db: Database, input: SignInStart) {
  const connector = connectorById(input.connectorId);
  if (!connector || !(await connectorEnabled(db, input.workspaceId, connector.id)))
    throw new ConnectorError('connector_not_enabled');
  const auth = await discoverAuthorization(input.io, connector);
  const client = await registeredClient(db, input.io, { connector, auth });
  const [verifier, state, nonce] = [secret(), secret(), secret()];
  const now = new Date();
  await db
    .deleteFrom('agent_connector_oauth_states')
    .where('workspace_id', '=', input.workspaceId)
    .where('user_id', '=', input.userId)
    .where((eb) => eb.or([eb('expires_at', '<=', now), eb('consumed_at', 'is not', null)]))
    .execute();
  await db
    .insertInto('agent_connector_oauth_states')
    .values({
      id: randomUUID(),
      state_hash: digest(state),
      browser_nonce_hash: digest(nonce),
      workspace_id: input.workspaceId,
      user_id: input.userId,
      connector_id: connector.id,
      client_ref: client.id,
      code_verifier_encrypted: encryptToken(verifier),
      return_to: input.returnTo,
      expires_at: new Date(now.getTime() + agentConnectors.state_ttl_seconds * 1000),
      consumed_at: null,
      created_at: now,
    })
    .execute();
  const url = authorizeUrl(client.authorization_endpoint, {
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: client.redirect_uri,
    code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    code_challenge_method: 'S256',
    state,
    resource: client.resource,
    ...scopeParam(connector),
    ...connector.authorize_params,
  });
  return { url, nonce, maxAge: agentConnectors.state_ttl_seconds };
}

type SignInReturn = Readonly<{ state: string; nonce: string; signedInUserId: string | null }>;

async function consumeState(db: Database, { state, nonce, signedInUserId }: SignInReturn) {
  if (signedInUserId === null) throw new ConnectorError('connector_state_invalid');
  const now = new Date();
  const row = await db
    .updateTable('agent_connector_oauth_states')
    .set({ consumed_at: now })
    .where('state_hash', '=', digest(state))
    .where('browser_nonce_hash', '=', digest(nonce))
    .where('user_id', '=', signedInUserId)
    .where('consumed_at', 'is', null)
    .where('expires_at', '>', now)
    .returningAll()
    .executeTakeFirst();
  if (!row) throw new ConnectorError('connector_state_invalid');
  const member = await memberCan(db, row.workspace_id, row.user_id, 'run');
  const user = await db
    .selectFrom('users')
    .select('is_active')
    .where('id', '=', row.user_id)
    .executeTakeFirst();
  if (!member || !user?.is_active) throw new ConnectorError('connector_state_invalid');
  return row;
}

export async function completeSignIn(
  db: Database,
  input: SignInReturn & Readonly<{ code: string; io: ConnectorFetch }>,
) {
  const row = await consumeState(db, input);
  const connector = connectorById(row.connector_id);
  if (!connector || !(await connectorEnabled(db, row.workspace_id, connector.id)))
    throw new ConnectorError('connector_not_enabled');
  const client = await db
    .selectFrom('agent_connector_clients')
    .selectAll()
    .where('id', '=', row.client_ref)
    .executeTakeFirstOrThrow();
  const tokens = await requestTokens(input.io, client, {
    grant_type: 'authorization_code',
    code: input.code,
    code_verifier: integrationSecrets().cipher.decrypt(row.code_verifier_encrypted),
    redirect_uri: client.redirect_uri,
  });
  const tools = await fetchToolList({
    io: input.io,
    connector,
    token: tokens.accessToken,
    signal: AbortSignal.timeout(agentConnectors.tool_list_wait_ms),
  }).catch(() => null);
  await saveGrant(db, {
    member: { workspaceId: row.workspace_id, userId: row.user_id },
    connectorId: connector.id,
    clientRef: client.id,
    tokens,
    tools,
  });
  return { connectorId: connector.id, returnTo: row.return_to };
}
