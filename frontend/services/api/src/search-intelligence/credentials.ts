/**
 * The workspace's own DataForSEO connection a Search Intelligence analysis
 * runs on, and its decrypted login pair.
 */
import { asApiErrorCode } from '@citeladder/contracts/error-codes';
import type { Selectable } from 'kysely';

import type { Database } from '../db/database.ts';
import type { WorkspaceScope } from '../db/workspace-scope.ts';
import { ApiError } from '../errors.ts';
import type { ProviderConnections, SearchIntelligenceRuns } from '../generated/db-schema.ts';
import { onlyOf } from '../lists.ts';
import { providers } from '../config/providers.ts';
import { si } from './requests.ts';

type Connection = Selectable<ProviderConnections>;
type Run = Pick<
  Selectable<SearchIntelligenceRuns>,
  'connection_id' | 'connection_revision' | 'credential_source' | 'workspace_id'
>;

export function workspaceConnections(db: Database, workspace: WorkspaceScope) {
  return workspace
    .selectFrom(db, 'provider_connections')
    .selectAll()
    .where('transport_provider', '=', si.transport_provider)
    .where('credential_source', '=', 'byok')
    .where('active', '=', true)
    .where('last_test_status', '=', providers.test_status_ok)
    .where('api_key_encrypted', '!=', '')
    .orderBy('created_at')
    .execute();
}

/** The connection a new review freezes; refused unless exactly one is usable. */
export async function reviewConnection(
  db: Database,
  workspace: WorkspaceScope,
  connectionId: string | null,
): Promise<Connection> {
  const eligible = (await workspaceConnections(db, workspace)).filter(
    (item) => !connectionId || item.id === connectionId,
  );
  const connection = onlyOf(eligible);
  if (!connection)
    throw new ApiError(422, 'Select one eligible DataForSEO connection', {
      code: asApiErrorCode(
        eligible.length ? 'dataforseo_connection_ambiguous' : 'dataforseo_connection_required',
      ),
    });
  return connection;
}

export async function runConnection(db: Database, run: Run) {
  const connectionId = run.connection_id;
  if (!connectionId) return undefined;
  return await db
    .selectFrom('provider_connections')
    .selectAll()
    .where('id', '=', connectionId)
    .where('workspace_id', '=', run.workspace_id)
    .where('transport_provider', '=', si.transport_provider)
    .where('credential_source', '=', run.credential_source)
    .where('active', '=', true)
    .where('credential_revision', '=', run.connection_revision)
    .executeTakeFirst();
}
