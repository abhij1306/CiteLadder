import { randomUUID } from 'node:crypto';

import type { Database } from '../db/database.ts';
import { ApiError } from '../errors.ts';
import { IntegrationClient } from '../integrations/client.ts';
import { endpoints, integrationSettings, OAUTH_PROVIDERS } from '../integrations/config.ts';
import {
  claimRevocation,
  markGrantRevoked,
  pendingRevocations,
  releaseRevocationClaim,
} from '../integrations/grants.ts';
import { extendGrantedHistory } from '../integrations/history-backfill.ts';
import { enqueueSyncRun } from '../integrations/sync.ts';
import { projectLive } from '../projects/live.ts';
import { getLogger } from '../logging.ts';

const logger = getLogger('workers.integration-dispatcher');
const settings = integrationSettings();
const passedOver: ReadonlySet<string> = new Set([
  'sync_active_window_conflict',
  'sync_target_unresolved',
]);

export class IntegrationDispatcher {
  readonly #db: Database;
  readonly #client: Pick<IntegrationClient, 'secrets' | 'revoke'>;
  readonly #automatic: { scheduledSync: boolean; historyExtension: boolean };

  constructor(
    db: Database,
    client: Pick<IntegrationClient, 'secrets' | 'revoke'> = new IntegrationClient(),
    {
      scheduledSync = settings.scheduled_sync_enabled,
      historyExtension = settings.history_extension_enabled,
    }: { scheduledSync?: boolean; historyExtension?: boolean } = {},
  ) {
    this.#db = db;
    this.#client = client;
    this.#automatic = { scheduledSync, historyExtension };
  }

  async runOnce(canAdmit = () => true): Promise<void> {
    if (canAdmit()) await this.#revoke(canAdmit);
    if (this.#automatic.scheduledSync && canAdmit()) await this.#schedule(canAdmit);
    if (this.#automatic.historyExtension && canAdmit())
      await extendGrantedHistory(this.#db, canAdmit);
  }

  async #schedule(canAdmit: () => boolean): Promise<void> {
    const targets = await this.#db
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
      .select([
        'mapping.id as mapping_id',
        'mapping.workspace_id',
        'mapping.connection_id',
        'mapping.project_id',
      ])
      .leftJoinLateral(
        (eb) =>
          eb
            .selectFrom('integration_sync_runs as run')
            .select('run.created_at as last_scheduled')
            .whereRef('run.project_id', '=', 'mapping.project_id')
            .whereRef('run.property_ref', '=', 'mapping.property_ref')
            .whereRef('run.connection_id', '=', 'mapping.connection_id')
            .whereRef('run.workspace_id', '=', 'mapping.workspace_id')
            .where('run.status', '!=', 'cancelled')
            .where('run.sync_kind', 'in', ['scheduled', 'catch_up'])
            .orderBy('run.created_at', 'desc')
            .limit(1)
            .as('scheduled'),
        (join) => join.onTrue(),
      )
      .select('scheduled.last_scheduled')
      .where('mapping.status', '=', 'active')
      .where(projectLive('mapping.project_id'))
      .where('grant.status', '=', 'connected')
      .where('connection.provider', 'in', [...OAUTH_PROVIDERS, 'bigcommerce'])
      .execute();
    const now = Date.now();
    for (const target of targets) {
      if (!canAdmit()) break;
      if (
        target.last_scheduled &&
        now - new Date(target.last_scheduled).getTime() < settings.sync_cadence_seconds * 1000
      )
        continue;
      try {
        await enqueueSyncRun(this.#db, {
          workspaceId: target.workspace_id,
          connectionId: target.connection_id,
          mappingId: target.mapping_id,
          projectId: target.project_id,
          syncKind: 'scheduled',
        });
      } catch (error) {
        if (error instanceof ApiError && passedOver.has(error.code)) continue;
        throw error;
      }
    }
  }

  async #revoke(canAdmit: () => boolean): Promise<void> {
    const grants = await pendingRevocations(this.#db, 20);
    for (const candidate of grants) {
      if (!canAdmit()) break;
      await this.#revokeGrant(candidate.id, candidate.workspace_id); // NOSONAR
    }
  }

  async #revokeGrant(grantId: string, workspaceId: string): Promise<void> {
    const client = this.#client;
    const claim = { workspaceId, grantId, claimId: randomUUID() };
    const grant = await claimRevocation(this.#db, claim);
    if (!grant) return;
    try {
      let token: string | null;
      try {
        token = client.secrets.cipher.decrypt(
          grant.refresh_token_encrypted || grant.access_token_encrypted,
        );
      } catch {
        token = null;
      }
      if (
        token !== null &&
        Object.hasOwn(endpoints.INTEGRATION_OAUTH_REVOKE_URLS, grant.transport)
      ) {
        await client.revoke(
          grant.transport as keyof typeof endpoints.INTEGRATION_OAUTH_REVOKE_URLS,
          token,
        );
      }
      await markGrantRevoked(this.#db, { ...claim, tokenRevision: grant.token_revision });
    } catch (error) {
      await releaseRevocationClaim(this.#db, {
        ...claim,
        errorCode: error instanceof Error ? error.name : 'provider_api_error',
      });
      logger.warning('integration_revoke_failed', { grant_id: grantId });
    }
  }
}
