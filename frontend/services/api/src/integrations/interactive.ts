import { setTimeout as sleep } from 'node:timers/promises';
import type { ServiceConfig } from '../config.ts';
import { interactiveExecution } from '../config/execution.ts';
import type { Database } from '../db/database.ts';
import { interactiveSyncSlots } from '../http/interactive-slots.ts';
import { leaseSignal } from '../queue/heartbeat.ts';
import { IntegrationWorker } from '../workers/integration-worker.ts';
import { IntegrationClient } from './client.ts';
import { integrationPolicy } from './config.ts';
import { freshAccessToken } from './tokens.ts';

const runnerOnlyProviders: readonly string[] = integrationPolicy.runner_only_providers;

type SyncTarget = Readonly<{
  workspaceId: string;
  userId: string;
  connectionId: string;
  provider: string;
  runId?: string;
  mappingId?: string;
}>;

export async function executeInteractiveSyncs(
  db: Database,
  config: ServiceConfig,
  target: SyncTarget,
) {
  if (!target.runId && !target.mappingId) return;
  if (runnerOnlyProviders.includes(target.provider)) return;
  const slot = interactiveSyncSlots.tryAcquire(target);
  if (slot === null) return;
  try {
    const timeout = AbortSignal.timeout(interactiveExecution.timeoutSeconds * 1000);
    await runQueuedSyncs(db, config, { ...target, signal: leaseSignal(timeout, slot.signal) });
  } finally {
    slot.release();
  }
}

async function runQueuedSyncs(
  db: Database,
  config: ServiceConfig,
  target: SyncTarget & { signal: AbortSignal },
) {
  const { workspaceId, connectionId, signal } = target;
  const client = new IntegrationClient(config.settings, {
    fetch: (url, init) => fetch(url, { ...init, signal: leaseSignal(signal, init?.signal) }),
    sleep: (ms) => sleep(ms, undefined, { signal }),
  });
  let query = db
    .selectFrom('integration_sync_runs')
    .select('id')
    .where('workspace_id', '=', workspaceId)
    .where('connection_id', '=', connectionId)
    .where('status', 'in', ['queued', 'retry_wait'])
    .where('available_at', '<=', new Date())
    .whereRef('attempt_count', '<', 'max_attempts');
  if (target.runId) query = query.where('id', '=', target.runId);
  if (target.mappingId) query = query.where('mapping_id', '=', target.mappingId);
  const rows = await query
    .orderBy('window_end', 'desc')
    .orderBy('available_at')
    .limit(interactiveExecution.concurrency)
    .execute();
  const deadline = performance.now() + interactiveExecution.admissionSeconds * 1000;
  for (const row of rows) {
    if (signal.aborted || performance.now() >= deadline) break;
    const worker = new IntegrationWorker(
      db,
      client,
      client.settings,
      (database, grantId, workspace, _client, rejected) =>
        freshAccessToken(database, grantId, workspace, client, rejected),
      { workspaceId, runId: row.id },
    );
    await worker.runOnce(signal);
  }
}
