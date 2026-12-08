import { createHash, randomUUID } from 'node:crypto';
import { sql } from 'kysely';

import { policy } from '../config.ts';
import { queueRecovery } from '../config/queue-recovery.ts';
import { recoverIntegrationLeases } from '../queue/recovery.ts';
import { leaseSignal, maintainLease } from '../queue/heartbeat.ts';
import { logLaneFailure } from '../queue/lane-log.ts';
import type { Database } from '../db/database.ts';
import { getLogger } from '../logging.ts';
import type { ImportPage } from '../integrations/client.ts';
import type { Dataset, IntegrationProvider } from '../integrations/config.ts';
import { IntegrationClient, IntegrationError } from '../integrations/client.ts';
import {
  integrationPolicy,
  integrationSettings,
  pageRows,
  rowCap,
} from '../integrations/config.ts';
import { freshAccessToken } from '../integrations/tokens.ts';
import { normalizedRows } from '../integrations/normalize.ts';
import { syncMerchantCenter } from '../integrations/merchant-center-sync.ts';
import { insertImportArtifact } from '../integrations/import-artifacts.ts';
import { extractMetadata } from '../integrations/partitions.ts';
import { projectHosts } from '../integrations/host-scope.ts';
import { recordIntegrationEvents } from '../integrations/events.ts';
import { markGrantNeedsReauth } from '../integrations/grants.ts';
import {
  activeSyncTarget,
  artifactOffset,
  selectedItemDataset,
} from '../integrations/sync-state.ts';
import { enqueuePostSyncProjections } from '../integrations/projections.ts';
import { INTEGRATION_LANE, TaskQueue, type FenceStrength } from '../queue/task-queue.ts';
import { fitsIndexKey } from '../db/index-key.ts';
import {
  failureCode,
  failureDetail,
  retryableFailure,
  importTemplates,
  startedEvents,
  templateRange,
} from './integration-worker-support.ts';
import {
  adoptGa4Metadata,
  insertMetricRows,
  pruneSupersededMetricRows,
} from './integration-metric-rows.ts';
import { syncBigCommerceCatalog } from '../commerce/bigcommerce-sync.ts';

const logger = getLogger('workers.integrations');
const statuses = policy.task_queue.statuses;
const templates = Object.values(integrationPolicy.datasets);
const excluded = new Set(integrationPolicy.excluded_datasets);
const DEADLINE = Symbol('deadline');

type Run = {
  id: string;
  provider: string;
  workspace_id: string;
  connection_id: string;
  mapping_id: string;
  project_id: string;
  property_ref: string;
  sync_kind: string;
  window_start: string;
  window_end: string;
  resync_seq: number;
  attempt_count: number;
  max_attempts: number;
};

type Artifact = { dataset: string; query_snapshot: unknown; row_count: number };

async function enqueueFailedProjections(trx: Database, run: Run) {
  if (run.provider !== 'bigcommerce') await enqueuePostSyncProjections(trx, run, true);
}

export class IntegrationWorker {
  readonly #db: Database;
  readonly owner = `integration-worker-ts-${randomUUID()}`;
  readonly #client: Pick<IntegrationClient, 'page'>;
  readonly #settings: ReturnType<typeof integrationSettings>;
  readonly #tokenResolver: typeof freshAccessToken;
  readonly #scope?: { workspaceId: string; runId: string };
  readonly #queue: TaskQueue<'integration_sync_runs'>;
  #committedPages = 0;
  #firstRequestAt: number | null = null;
  #startedAt = 0;

  constructor(
    db: Database,
    client: Pick<IntegrationClient, 'page'> = new IntegrationClient(),
    settings: ReturnType<typeof integrationSettings> = integrationSettings(),
    tokenResolver: typeof freshAccessToken = freshAccessToken,
    scope?: { workspaceId: string; runId: string },
  ) {
    this.#db = db;
    this.#client = client;
    this.#settings = settings;
    this.#tokenResolver = tokenResolver;
    this.#scope = scope;
    this.#queue = new TaskQueue(db, INTEGRATION_LANE, {
      leaseTtlSeconds: settings.lease_ttl_seconds,
    });
  }

  async runOnce(signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    await recoverIntegrationLeases(this.#db, queueRecovery.batchSize, this.#scope);
    if (signal?.aborted) return false;
    const run = await this.#claim();
    if (!run) return false;
    const heartbeat = maintainLease(
      () => this.#queue.heartbeat(run.id, this.owner, run.workspace_id, run.attempt_count),
      this.#settings.heartbeat_interval_seconds * 1000,
      (error) => logger.exception('integration_heartbeat_failed', error, { sync_run_id: run.id }),
    );
    this.#committedPages = 0;
    this.#firstRequestAt = null;
    this.#startedAt = performance.now();
    try {
      await this.#execute(run, leaseSignal(heartbeat.signal, signal));
      if (!heartbeat.signal.aborted) await this.#finish(run, null);
    } catch (error) {
      if (!heartbeat.signal.aborted) await this.#finish(run, signal?.aborted ? DEADLINE : error);
    } finally {
      await heartbeat.stop();
    }
    if (!signal?.aborted)
      await pruneSupersededMetricRows(this.#db, run, signal).catch((error: unknown) =>
        logger.exception('integration_prune_failed', error, { sync_run_id: run.id }),
      );
    return true;
  }

  async #claim(): Promise<Run | null> {
    const scope = this.#scope;
    let window: Pick<Run, 'window_start' | 'window_end' | 'provider'> | undefined;
    const [row] = await this.#queue.claim({
      owner: this.owner,
      where:
        scope &&
        ((column) =>
          sql<boolean>`${column('workspace_id')} = ${scope.workspaceId} and ${column('id')} = ${scope.runId}`),
      onClaimed: async (trx, claimed) => {
        await startedEvents(trx, claimed);
        const [run] = claimed;
        if (!run) return;
        window = await trx
          .selectFrom('integration_sync_runs as run')
          .innerJoin('integration_property_mappings as mapping', (join) =>
            join
              .onRef('mapping.id', '=', 'run.mapping_id')
              .onRef('mapping.workspace_id', '=', 'run.workspace_id'),
          )
          .select([
            'mapping.provider',
            sql<string>`run.window_start::text`.as('window_start'),
            sql<string>`run.window_end::text`.as('window_end'),
          ])
          .where('run.id', '=', run.id)
          .where('run.workspace_id', '=', run.workspace_id)
          .executeTakeFirstOrThrow();
      },
    });
    return row && window ? { ...row, ...window } : null;
  }

  nextDue(): Promise<Date | null> {
    return this.#queue.nextDue();
  }

  #held(db: Database, run: Run, strength: FenceStrength = 'update') {
    return this.#queue.fence(db, run, this.owner, [statuses.running], strength);
  }

  async #execute(run: Run, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    await this.#db.transaction().execute(async (trx) => {
      await this.#ownedTarget(trx, run);
    });
    const connection = await this.#db
      .selectFrom('integration_connections as connection')
      .innerJoin('integration_oauth_grants as grant', 'grant.id', 'connection.grant_id')
      .select([
        'connection.provider',
        'connection.grant_id',
        'connection.dataset_capabilities',
        'grant.status as grant_status',
      ])
      .where('connection.id', '=', run.connection_id)
      .where('connection.workspace_id', '=', run.workspace_id)
      .where('grant.workspace_id', '=', run.workspace_id)
      .executeTakeFirst();
    if (!connection)
      throw new IntegrationError('unmapped_property', 'Integration connection no longer exists');
    if (connection.grant_status !== 'connected')
      throw new IntegrationError('grant_auth_failed', 'Integration grant needs reconnection');
    if (run.provider === 'bigcommerce') {
      await syncBigCommerceCatalog(this.#db, run, {
        signal,
        held: (trx) => this.#held(trx, run),
      });
      return;
    }
    if (connection.provider === 'merchant_center') {
      await this.#merchantCenter(run, connection.grant_id, signal);
      return;
    }
    const provider = connection.provider as 'gsc' | 'ga4' | 'bing';
    const artifacts = await this.#db
      .selectFrom('integration_import_artifacts')
      .select(['dataset', 'query_snapshot', 'row_count'])
      .where('sync_run_id', '=', run.id)
      .where('workspace_id', '=', run.workspace_id)
      .execute();
    await this.#importTemplates(
      run,
      provider,
      connection.grant_id,
      this.#selectedTemplates(provider, connection.dataset_capabilities).flatMap((template) =>
        importTemplates(template, run.sync_kind),
      ),
      artifacts,
      signal,
    );
  }

  async #importTemplates(
    run: Run,
    provider: IntegrationProvider,
    grantId: string,
    templates: Dataset[],
    artifacts: Artifact[],
    signal: AbortSignal,
  ): Promise<void> {
    const [template, ...remaining] = templates;
    if (!template) return;
    signal.throwIfAborted();
    await this.#importDataset(run, provider, grantId, template, artifacts, signal);
    await this.#importTemplates(run, provider, grantId, remaining, artifacts, signal);
  }

  async #merchantCenter(run: Run, grantId: string, signal: AbortSignal) {
    const client = this.#client;
    if (!(client instanceof IntegrationClient))
      throw new IntegrationError('provider_api_error', 'Merchant Center needs the provider client');
    await syncMerchantCenter({
      db: this.#db,
      run,
      client,
      settings: this.#settings,
      signal,
      fence: (db) => this.#ownedTarget(db, run, 'keyShare'),
      token: (rejected) => {
        this.#firstRequestAt ??= performance.now();
        return this.#tokenResolver(this.#db, grantId, run.workspace_id, undefined, rejected);
      },
      committed: () => (this.#committedPages += 1),
    });
  }

  #selectedTemplates(provider: IntegrationProvider, capabilities: unknown) {
    const selected = selectedItemDataset(capabilities);
    return templates.filter(
      (template) =>
        template.provider === provider &&
        !excluded.has(template.dataset) &&
        (provider !== 'ga4' ||
          !template.dataset.startsWith('ga4_item_') ||
          template.dataset === selected),
    );
  }

  async #importDataset(
    run: Run,
    provider: IntegrationProvider,
    grantId: string,
    initial: Dataset,
    artifacts: Artifact[],
    signal: AbortSignal,
  ): Promise<void> {
    let template = initial;
    const size = pageRows(this.#settings, template);
    const cap = rowCap(this.#settings, template);
    const previousPages = artifacts.filter((item) => item.dataset === template.dataset);
    const offsets = new Set(previousPages.map((item) => artifactOffset(item.query_snapshot)));
    if (provider === 'bing' && offsets.has(0)) return;
    const lastOffset = Math.max(...offsets);
    if (
      previousPages.some(
        (item) =>
          artifactOffset(item.query_snapshot) >= 0 &&
          artifactOffset(item.query_snapshot) === lastOffset &&
          item.row_count < size,
      )
    )
      return;
    let offset = offsets.size ? lastOffset + size : 0;
    for (let pageNumber = 0; pageNumber < this.#settings.sync_max_pages; pageNumber += 1) {
      signal.throwIfAborted();
      if (offset >= cap) return;
      if (offsets.has(offset)) {
        offset += size;
        continue;
      }
      await this.#db.transaction().execute(async (trx) => {
        await this.#ownedTarget(trx, run);
      });
      const fetched = await this.#fetchPage(
        run,
        provider,
        grantId,
        template,
        offset,
        offsets.size > 0,
        signal,
      );
      signal.throwIfAborted();
      template = fetched.template;
      await this.#persistPage(run, provider, template, offset, fetched.page);
      offsets.add(offset);
      this.#committedPages += 1;
      if (provider === 'bing' || fetched.page.rawRowCount < size) return;
      offset += size;
      if (pageNumber === this.#settings.sync_max_pages - 1)
        throw new IntegrationError(
          'provider_api_error',
          'Integration paging exceeded its configured bound',
        );
    }
  }

  async #fetchPage(
    run: Run,
    provider: IntegrationProvider,
    grantId: string,
    template: Dataset,
    offset: number,
    hasPages: boolean,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    let page;
    try {
      page = await this.#page(run, provider, grantId, template, offset);
    } catch (error) {
      if (
        !(error instanceof IntegrationError) ||
        error.code !== integrationPolicy.contracts.ERROR_GA4_DIMENSION_INCOMPATIBLE ||
        template.dataset !== 'ga4_item_source_medium_daily' ||
        hasPages
      )
        throw error;
      signal.throwIfAborted();
      template = await this.#itemFallback(run);
      signal.throwIfAborted();
      page = await this.#page(run, provider, grantId, template, offset);
    }

    return { page, template };
  }

  async #page(
    run: Run,
    provider: IntegrationProvider,
    grantId: string,
    template: Dataset,
    offset: number,
  ) {
    const fetch = (token: string) => {
      this.#firstRequestAt ??= performance.now();
      return this.#client.page(
        provider,
        token,
        run.property_ref,
        template,
        templateRange(run, template).start,
        templateRange(run, template).end,
        offset,
      );
    };
    const token = await this.#tokenResolver(this.#db, grantId, run.workspace_id);
    try {
      return await fetch(token);
    } catch (error) {
      if (!(error instanceof IntegrationError) || error.httpStatus !== 401) throw error;
      return fetch(
        await this.#tokenResolver(this.#db, grantId, run.workspace_id, undefined, token),
      );
    }
  }

  async #persistPage(
    run: Run,
    provider: IntegrationProvider,
    template: Dataset,
    offset: number,
    page: ImportPage,
  ): Promise<void> {
    const encoded = JSON.stringify(page.payload);
    if (Buffer.byteLength(encoded, 'utf8') > this.#settings.max_inline_payload_bytes)
      throw new IntegrationError(
        'payload_too_large',
        'Integration page exceeds the configured payload limit',
      );
    const id = randomUUID();
    const payloadHash = createHash('sha256').update(encoded).digest('hex');
    const snapshot = {
      dimensions: template.dimensions,
      metrics: template.metrics,
      date_range: templateRange(run, template),
      startRow: offset,
      partition_complete:
        provider === 'bing' || page.rawRowCount < pageRows(this.#settings, template),
    };
    const normalized = normalizedRows(
      provider,
      template.dataset,
      template,
      page.payload,
      templateRange(run, template).start,
      templateRange(run, template).end,
    );
    const rows = normalized.rows.filter((row) => fitsIndexKey(run.property_ref, row.dimension_key));
    const invalid = normalized.invalid + normalized.rows.length - rows.length;
    const { received } = normalized;
    const metadata = extractMetadata(
      page.payload,
      invalid > 0 || received !== page.rawRowCount,
      provider,
    );
    await this.#db.transaction().execute(async (trx) => {
      await this.#ownedTarget(trx, run, 'keyShare');
      const hosts =
        template.dataset === 'ga4_landing_daily'
          ? await projectHosts(trx, run.workspace_id, run.project_id)
          : null;
      const excludedRows = hosts
        ? rows.filter(
            (row) =>
              !hosts.has(
                row.dimension_key
                  .split(integrationPolicy.dimension_separator)
                  .at(-2)!
                  .toLowerCase(),
              ),
          )
        : [];
      const excludedByDate: Record<string, number> = {};
      for (const row of excludedRows)
        excludedByDate[row.date] = (excludedByDate[row.date] ?? 0) + 1;
      await insertImportArtifact(trx, {
        id,
        sync_run_id: run.id,
        connection_id: run.connection_id,
        workspace_id: run.workspace_id,
        provider,
        dataset: template.dataset,
        query_snapshot: JSON.stringify(snapshot),
        payload_hash: payloadHash,
        fetched_at: new Date(),
        row_count: page.rawRowCount,
        payload: encoded,
        extract_metadata: JSON.stringify({
          ...metadata,
          capped:
            page.rawRowCount >= pageRows(this.#settings, template) &&
            offset + pageRows(this.#settings, template) >= rowCap(this.#settings, template),
          excluded_host_rows: excludedRows.length,
          excluded_host_rows_by_date: excludedByDate,
        }),
        created_at: new Date(),
      });
      await insertMetricRows(trx, {
        run,
        provider,
        dataset: template.dataset,
        artifactId: id,
        rows,
      });
      if (provider === 'ga4') await adoptGa4Metadata(trx, run, metadata);
    });
  }

  async #ownedTarget(db: Database, run: Run, strength: FenceStrength = 'update') {
    if (!(await this.#held(db, run, strength)))
      throw new IntegrationError('provider_api_error', 'Integration sync lease was lost');
    return activeSyncTarget(db, run);
  }

  #itemFallback(run: Run) {
    return this.#db.transaction().execute(async (trx) => {
      const connection = await this.#ownedTarget(trx, run);
      const template = templates.find((item) => item.dataset === 'ga4_item_channel_group_daily');
      if (!template) throw new Error('GA4 item fallback policy is missing');
      const capabilities =
        typeof connection.dataset_capabilities === 'object' &&
        connection.dataset_capabilities !== null
          ? connection.dataset_capabilities
          : {};
      await trx
        .updateTable('integration_connections')
        .set({
          dataset_capabilities: JSON.stringify({
            ...capabilities,
            [integrationPolicy.ga4_capability_key]: {
              selected_dataset: template.dataset,
              source_granularity: integrationPolicy.ga4_fallback_granularity,
              reason: integrationPolicy.contracts.ERROR_GA4_DIMENSION_INCOMPATIBLE,
              version: integrationPolicy.ga4_capability_version,
            },
          }),
          updated_at: new Date(),
        })
        .where('id', '=', run.connection_id)
        .where('workspace_id', '=', run.workspace_id)
        .execute();
      return template;
    });
  }

  async #finish(run: Run, failure: unknown): Promise<void> {
    const now = new Date();
    await this.#db.transaction().execute(async (trx) => {
      if (!(await this.#held(trx, run))) return;
      if (failure === null) {
        try {
          await this.#ownedTarget(trx, run);
        } catch (error) {
          failure = error;
        }
      }
      if (failure === null) await this.#succeed(trx, run, now);
      else if (failure === DEADLINE) await this.#release(trx, run, now);
      else await this.#fail(trx, run, now, failure);
    });
  }

  async #release(trx: Database, run: Run, now: Date): Promise<void> {
    const started = this.#firstRequestAt;
    const admittedLate =
      started === null ||
      performance.now() - started < this.#settings.sync_request_timeout_seconds * 1000;
    const refund = this.#committedPages > 0 || admittedLate ? 1 : 0;
    const exhausted = run.attempt_count - refund >= run.max_attempts;
    if (exhausted) {
      await this.#fail(
        trx,
        run,
        now,
        new IntegrationError('provider_api_error', 'Execution deadline reached', false),
      );
      return;
    }
    await trx
      .updateTable('integration_sync_runs')
      .set({
        status: statuses.queued,
        available_at: now,
        attempt_count: run.attempt_count - refund,
        lease_owner: null,
        lease_expires_at: null,
        error_code: '',
        error_detail: '',
        updated_at: now,
      })
      .where('id', '=', run.id)
      .execute();
  }

  async #succeed(trx: Database, run: Run, now: Date): Promise<void> {
    await trx
      .updateTable('integration_sync_runs')
      .set({
        status: statuses.succeeded,
        completed_at: now,
        lease_owner: null,
        lease_expires_at: null,
        updated_at: now,
        error_code: '',
        error_detail: '',
      })
      .where('id', '=', run.id)
      .execute();
    await trx
      .updateTable('integration_connections')
      .set({ last_synced_at: now, updated_at: now })
      .where('id', '=', run.connection_id)
      .where('workspace_id', '=', run.workspace_id)
      .execute();
    await recordIntegrationEvents(trx, [
      {
        workspaceId: run.workspace_id,
        connectionId: run.connection_id,
        type: 'integration.sync_finished',
        message: 'Integration sync completed',
        payload: { sync_run_id: run.id },
        at: now,
      },
    ]);
    await enqueuePostSyncProjections(trx, run);
  }

  async #fail(trx: Database, run: Run, now: Date, failure: unknown): Promise<void> {
    const error = failure instanceof Error ? failure : new Error(failureDetail(failure));
    const retryable = retryableFailure(failure);
    const retry = retryable && run.attempt_count < run.max_attempts;
    const retryDelay = this.#retryDelay(run, failure);
    await trx
      .updateTable('integration_sync_runs')
      .set({
        status: retry ? statuses.retry_wait : statuses.failed,
        available_at: retry ? new Date(now.getTime() + retryDelay * 1000) : now,
        completed_at: retry ? null : now,
        lease_owner: null,
        lease_expires_at: null,
        updated_at: now,
        error_code: failureCode(failure),
        error_detail: error.message.slice(0, 512),
      })
      .where('id', '=', run.id)
      .execute();
    const reauth =
      failure instanceof IntegrationError &&
      failure.code === 'grant_auth_failed' &&
      (await markGrantNeedsReauth(trx, {
        workspaceId: run.workspace_id,
        connectionId: run.connection_id,
        at: now,
      }));
    await recordIntegrationEvents(trx, [
      {
        workspaceId: run.workspace_id,
        connectionId: run.connection_id,
        type: reauth ? 'integration.reauth_required' : 'integration.sync_finished',
        message: retry ? 'Integration sync will retry' : 'Integration sync failed',
        payload: {
          sync_run_id: run.id,
          error_code: failureCode(failure),
          retry,
        },
        at: now,
      },
    ]);
    logLaneFailure(INTEGRATION_LANE.table, run, {
      phase: run.sync_kind,
      startedAt: this.#startedAt,
      outcome: retry ? 'retry' : 'failed',
      error: failure,
      code: 'provider_api_error',
    });
    if (!retry) await enqueueFailedProjections(trx, run);
  }

  #retryDelay(run: Run, failure: unknown): number {
    if (failure instanceof IntegrationError && failure.retryAfter !== null)
      return Math.min(failure.retryAfter, this.#settings.retry_max_delay_seconds);
    if (failure instanceof IntegrationError && failure.httpStatus === 429)
      return this.#settings.retry_max_delay_seconds;
    return Math.min(
      this.#settings.retry_base_delay_seconds * 2 ** Math.max(0, run.attempt_count - 1),
      this.#settings.retry_max_delay_seconds,
    );
  }
}
