import type { Database } from '../db/database.ts';
import { notFound } from '../errors.ts';

export type AllowRef = Readonly<{
  workspaceId: string;
  userId: string;
  connectorId: string;
  tool: string;
}>;

export function memberAllows(
  db: Database,
  member: Readonly<{ workspaceId: string; userId: string }>,
) {
  return db
    .selectFrom('agent_connector_tool_allows')
    .select(['connector_id', 'tool_name'])
    .where('workspace_id', '=', member.workspaceId)
    .where('user_id', '=', member.userId)
    .orderBy('created_at')
    .execute();
}

export async function allowTool(db: Database, ref: AllowRef) {
  await db
    .insertInto('agent_connector_tool_allows')
    .values({
      workspace_id: ref.workspaceId,
      user_id: ref.userId,
      connector_id: ref.connectorId,
      tool_name: ref.tool,
      created_at: new Date(),
    })
    .onConflict((conflict) =>
      conflict.columns(['workspace_id', 'user_id', 'connector_id', 'tool_name']).doNothing(),
    )
    .execute();
}

export async function isAllowed(db: Database, ref: AllowRef) {
  const row = await db
    .selectFrom('agent_connector_tool_allows')
    .select('tool_name')
    .where('workspace_id', '=', ref.workspaceId)
    .where('user_id', '=', ref.userId)
    .where('connector_id', '=', ref.connectorId)
    .where('tool_name', '=', ref.tool)
    .executeTakeFirst();
  return row !== undefined;
}

export async function revokeAllow(db: Database, ref: AllowRef) {
  const removed = await db
    .deleteFrom('agent_connector_tool_allows')
    .where('workspace_id', '=', ref.workspaceId)
    .where('user_id', '=', ref.userId)
    .where('connector_id', '=', ref.connectorId)
    .where('tool_name', '=', ref.tool)
    .executeTakeFirst();
  if (!removed.numDeletedRows) throw notFound('Always-allowed tool');
}

export function revokeConnectorAllows(db: Database, ref: Omit<AllowRef, 'tool'>) {
  return db
    .deleteFrom('agent_connector_tool_allows')
    .where('workspace_id', '=', ref.workspaceId)
    .where('user_id', '=', ref.userId)
    .where('connector_id', '=', ref.connectorId)
    .execute();
}
