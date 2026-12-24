import type { CatalogImportRequest } from '@citeladder/contracts/commerce-requests';

import { budget, giveBackUse, spendBudget } from '../abuse/usage.ts';
import type { ServiceConfig } from '../config.ts';
import { loadWorkerSettings } from '../config/analytics.ts';
import { catalogImportWaitSeconds, interactiveExecution } from '../config/execution.ts';
import type { Database } from '../db/database.ts';
import { interactiveSlots, storeReadSlots } from '../http/interactive-slots.ts';
import { ApiError } from '../errors.ts';
import { fetchWebsite } from '../safe-fetch.ts';
import { leaseSignal } from '../queue/heartbeat.ts';
import { AnalyticsWorker } from '../workers/analytics-worker.ts';
import { stoppableIO } from '../integrations/bigcommerce.ts';
import { readBigCommerce } from './bigcommerce-sync.ts';
import { competitorDiscovery } from './discovery.ts';
import { competitorSearch } from './discovery-provider.ts';
import { stageImport } from './import.ts';
import { heavyWorkTurns } from '../http/work-turns.ts';
import { discoveries, type CommerceScope } from './reads.ts';
import { fetchShopifyStore } from './shopify-store.ts';

type StoreImport = Extract<CatalogImportRequest, { source: 'shopify' | 'bigcommerce' }>;

export const catalogTurn = <T>({ workspaceId }: CommerceScope, work: () => Promise<T>) =>
  heavyWorkTurns.run(workspaceId, work, { waitSeconds: catalogImportWaitSeconds });

async function spendStoreRead(db: Database, workspaceId: string) {
  const reads = budget('catalog_store_read', process.env);
  const at = new Date();
  try {
    await spendBudget(db, reads, workspaceId, { at });
    return () => giveBackUse(db, reads, workspaceId, at);
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 429) throw error;
    const wait = Number(new Headers(error.headers).get('retry-after')) * 1000;
    const again = new Date(Date.now() + wait).toISOString().slice(11, 16);
    throw new ApiError(
      429,
      `This workspace has read its stores ${reads.limit} times, the most in one hour. Try again after ${again} UTC.`,
      { code: error.code, headers: error.headers },
    );
  }
}

async function readStore(
  db: Database,
  actor: CommerceScope,
  { request, signal }: { request: StoreImport; signal: AbortSignal },
) {
  if (request.source === 'bigcommerce')
    return readBigCommerce(db, actor, {
      connectionId: request.connection_id,
      io: stoppableIO(signal),
    });
  const { host, content, partial } = await fetchShopifyStore(db, actor, request.store, { signal });
  return { format: 'shopify', content, label: host, partial } as const;
}

export function importStore(
  db: Database,
  actor: CommerceScope & { userId: string },
  { request, closed }: { request: StoreImport; closed: AbortSignal },
) {
  return storeReadSlots.run(actor, async (stopping) => {
    const giveBack = await spendStoreRead(db, actor.workspaceId);
    const signal = AbortSignal.any([closed, stopping]);
    const source = await readStore(db, actor, { request, signal });
    let started = false;
    try {
      return await catalogTurn(actor, () => {
        started = true;
        return stageImport(db, actor, source);
      });
    } catch (error) {
      if (!started) await giveBack();
      throw error;
    }
  });
}

export async function executeCompetitorDiscoveries(
  db: Database,
  config: ServiceConfig,
  scope: CommerceScope & { userId: string },
  taskIds: string[],
) {
  await discoveries(db, scope, taskIds);
  const slot = interactiveSlots.tryAcquire(scope);
  if (slot === null) return discoveries(db, scope, taskIds);
  try {
    await runDiscoveries(db, config, {
      taskScope: { workspaceId: scope.workspaceId, taskIds },
      stopping: slot.signal,
    });
  } finally {
    slot.release();
  }
  return discoveries(db, scope, taskIds);
}

async function runDiscoveries(
  db: Database,
  config: ServiceConfig,
  run: { taskScope: { workspaceId: string; taskIds: string[] }; stopping: AbortSignal },
) {
  const env = config.settings;
  const signal = AbortSignal.any([
    run.stopping,
    AbortSignal.timeout(interactiveExecution.timeoutSeconds * 1000),
  ]);
  const worker = new AnalyticsWorker(
    db,
    {
      ...loadWorkerSettings(env),
      drainBudgetSeconds: interactiveExecution.admissionSeconds,
    },
    {
      taskScope: run.taskScope,
      signal,
      executors: {
        commerce_competitor_discovery: competitorDiscovery({
          search: competitorSearch(env, (url, init) =>
            fetch(url, { ...init, signal: leaseSignal(signal, init?.signal) }),
          ),
          fetcher: (url, options) =>
            fetchWebsite(url, { ...options, signal: leaseSignal(signal, options.signal) }),
          signal,
        }),
      },
    },
  );
  await worker.runUntilIdle(run.taskScope.taskIds.length, signal);
}
