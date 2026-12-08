import type { AgentConnector } from '@citeladder/contracts/agent-connectors';
import { agentConnectors, connectorById } from '../config/agent-connectors.ts';
import type { Database } from '../db/database.ts';
import { notFound } from '../errors.ts';
import { integrationSecrets } from '../integrations/config.ts';
import { getLogger } from '../logging.ts';
import type { ConnectorFetch } from './http.ts';
import { memberAllows, revokeConnectorAllows } from './allows.ts';
import { removeGrant, revokeTokens } from './tokens.ts';
import { cachedToolsSchema } from './tools.ts';

const logger = getLogger('api.agent.connectors');

export type Member = Readonly<{ workspaceId: string; userId: string }>;

export async function connectorEnabled(db: Database, workspaceId: string, connectorId: string) {
  const row = await db
    .selectFrom('agent_connector_enablements')
    .select('connector_id')
    .where('workspace_id', '=', workspaceId)
    .where('connector_id', '=', connectorId)
    .executeTakeFirst();
  return row !== undefined;
}

export async function setConnectorEnabled(
  db: Database,
  input: Member & { connectorId: string; enabled: boolean },
) {
  if (!connectorById(input.connectorId)) throw notFound('Connector');
  if (!input.enabled) {
    await db
      .deleteFrom('agent_connector_enablements')
      .where('workspace_id', '=', input.workspaceId)
      .where('connector_id', '=', input.connectorId)
      .execute();
    return;
  }
  await db
    .insertInto('agent_connector_enablements')
    .values({
      workspace_id: input.workspaceId,
      connector_id: input.connectorId,
      enabled_by: input.userId,
      created_at: new Date(),
    })
    .onConflict((conflict) => conflict.columns(['workspace_id', 'connector_id']).doNothing())
    .execute();
}

export async function listConnectors(db: Database, member: Member): Promise<AgentConnector[]> {
  const [enabled, grants, allows] = await Promise.all([
    db
      .selectFrom('agent_connector_enablements')
      .select('connector_id')
      .where('workspace_id', '=', member.workspaceId)
      .execute(),
    db
      .selectFrom('agent_connector_grants')
      .select(['connector_id', 'status', 'created_at', 'tools', 'tools_fetched_at'])
      .where('workspace_id', '=', member.workspaceId)
      .where('user_id', '=', member.userId)
      .execute(),
    memberAllows(db, member),
  ]);
  const on = new Set(enabled.map((row) => row.connector_id));
  const byConnector = new Map(grants.map((grant) => [grant.connector_id, grant]));
  return agentConnectors.connectors.map((connector) => {
    const grant = byConnector.get(connector.id);
    const tools = cachedToolsSchema.safeParse(grant?.tools).data ?? [];
    const title = (name: string) => tools.find((tool) => tool.name === name)?.title ?? name;
    return {
      id: connector.id,
      name: connector.name,
      enabled: on.has(connector.id),
      connection: grant
        ? {
            status: grant.status === 'connected' ? 'connected' : 'needs_reauth',
            connected_at: grant.created_at.toISOString(),
            read_tools: grant.tools_fetched_at
              ? tools.filter((tool) => tool.read_only).length
              : null,
            write_tools: grant.tools_fetched_at
              ? tools.filter((tool) => !tool.read_only).length
              : null,
            allowed_tools: allows
              .filter((allow) => allow.connector_id === connector.id)
              .map((allow) => ({ name: allow.tool_name, title: title(allow.tool_name) })),
          }
        : { status: 'not_connected' },
    };
  });
}

export async function disconnectConnector(
  db: Database,
  input: Member & { connectorId: string; io: ConnectorFetch },
) {
  await revokeConnectorAllows(db, input);
  const removed = await removeGrant(db, input);
  if (!removed) throw notFound('Connector connection');
  const client = await db
    .selectFrom('agent_connector_clients')
    .selectAll()
    .where('id', '=', removed.client_ref)
    .executeTakeFirstOrThrow();
  const { cipher } = integrationSecrets();
  try {
    const tokens = [
      { value: removed.refresh_token_encrypted, hint: 'refresh_token' as const },
      { value: removed.access_token_encrypted, hint: 'access_token' as const },
    ].flatMap(({ value, hint }) => (value ? [{ token: cipher.decrypt(value), hint }] : []));
    const revoked = await revokeTokens(input.io, client, tokens);
    logger.info('connector_disconnected', { connector_id: input.connectorId, revoked });
  } catch (error) {
    logger.exception('connector_revoke_failed', error, { connector_id: input.connectorId });
  }
}
