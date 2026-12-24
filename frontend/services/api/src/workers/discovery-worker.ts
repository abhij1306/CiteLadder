import { randomUUID } from 'node:crypto';

import { sql } from 'kysely';

import { policy } from '../config.ts';
import { queueRecovery } from '../config/queue-recovery.ts';
import { recoverDiscoveryLeases } from '../queue/recovery.ts';
import { leaseSignal, maintainLease } from '../queue/heartbeat.ts';
import { logLaneFailure, logLaneFault } from '../queue/lane-log.ts';
import type { Database } from '../db/database.ts';
import {
  databaseFaultRetrySeconds,
  uncountedRetrySeconds,
  withTaskCalls,
} from '../queue/task-calls.ts';
import { jsonObject } from '../db/json.ts';
import { getLogger } from '../logging.ts';
import { discoveryProgress, discoveryRow } from '../projects/discovery.ts';
import { discoveryCreate, discoverySettings } from '../projects/discovery-inputs.ts';
import {
  failureFields,
  researchBrand,
  ResearchFailure,
  type ResearchDependencies,
} from '../projects/research.ts';
import { resolveSite } from '../projects/site-resolution.ts';
import { interpretingFor } from '../site-health/analysis/off-thread.ts';
import { FetchError, type WebsiteFetcher } from '../safe-fetch.ts';
import { controlledFetcher } from '../web-evidence/acquisition.ts';
import { meterFor, type Meter } from '../models/metering.ts';
import { DISCOVERY_LANE, TaskQueue, type TaskFor } from '../queue/task-queue.ts';

type DiscoveryTask = TaskFor<'brand_discovery_tasks'>;
type DiscoveryTarget = { workspaceId: string; discoveryId: string };

const cfg = policy.discovery.constants;
const RESEARCH = 'brand_research';
const logger = getLogger('app.workers.brand_discovery_worker');
type Result = Awaited<ReturnType<typeof researchBrand>>;
type WorkerDependencies = Omit<ResearchDependencies, 'meter'> & {
  meter?: (workspaceId: string) => Meter;
};
function isSiteFailure(error: unknown): error is FetchError {
  return (
    error instanceof FetchError &&
    ['invalid_url', 'site_not_found', 'ssrf_blocked', 'out_of_scope'].includes(error.code)
  );
}
function retryable(error: unknown, attempt: number, maximum: number) {
  if (error instanceof ResearchFailure && !error.retryable) return false;
  return error != null && !isSiteFailure(error) && attempt < maximum;
}
class RunnerStopped extends Error {}
function uncountedSeconds(error: unknown, task: DiscoveryTask, now: Date) {
  if (error instanceof RunnerStopped)
    return uncountedRetrySeconds({ since: task.created_at, at: now });
  return databaseFaultRetrySeconds(error, { since: task.created_at, at: now });
}
function settlement(
  error: unknown,
  held: DiscoveryTask,
  { now, backoffSeconds }: { now: Date; backoffSeconds: number },
) {
  const uncounted = uncountedSeconds(error, held, now);
  if (uncounted !== null)
    return { attempt: held.attempt_count, retry: true, retrySeconds: uncounted };
  const attempt = held.attempt_count + 1;
  return {
    attempt,
    retry: retryable(error, attempt, held.max_attempts),
    retrySeconds: backoffSeconds,
  };
}
function stoppedOr(error: unknown, signal?: AbortSignal) {
  const settled = isSiteFailure(error) || (error instanceof ResearchFailure && !error.retryable);
  return signal?.aborted && !settled
    ? new RunnerStopped('Runner stopped', { cause: error })
    : error;
}
function failureCode(error: unknown) {
  if (isSiteFailure(error)) return error.code;
  return error instanceof ResearchFailure ? error.code : cfg.error_brand_discovery;
}
function terminalStatus(retry: boolean, error: unknown) {
  if (retry) return policy.task_queue.statuses.retry_wait;
  return error != null ? policy.task_queue.statuses.failed : policy.task_queue.statuses.succeeded;
}
export class DiscoveryWorker {
  readonly queue: TaskQueue<'brand_discovery_tasks'>;
  readonly settings: ReturnType<typeof discoverySettings>;
  readonly db: Database;
  readonly dependencies: WorkerDependencies;
  constructor(db: Database, dependencies: WorkerDependencies = {}) {
    this.db = db;
    this.dependencies = dependencies;
    this.settings = discoverySettings(dependencies.env);
    if (this.settings.heartbeat_interval_seconds >= this.settings.lease_seconds)
      throw new Error('Discovery heartbeat must be shorter than the lease');
    this.queue = new TaskQueue(db, DISCOVERY_LANE, {
      leaseTtlSeconds: this.settings.lease_seconds,
    });
  }
  async claim(owner: string, target?: DiscoveryTarget): Promise<DiscoveryTask | null> {
    const [task] = await this.queue.claim({
      owner,
      kinds: [cfg.task_kind_brand_discovery],
      where:
        target &&
        ((column) =>
          sql<boolean>`${column('workspace_id')} = ${target.workspaceId} and ${column('discovery_id')} = ${target.discoveryId}`),
    });
    return task ?? null;
  }
  nextDue(): Promise<Date | null> {
    return this.queue.nextDue([cfg.task_kind_brand_discovery]);
  }
  #held(trx: Database, task: DiscoveryTask, owner: string) {
    return this.queue.fence(trx, task, owner, [policy.task_queue.statuses.running]);
  }
  async runOnce(owner: string, target?: DiscoveryTarget, signal?: AbortSignal): Promise<boolean> {
    const started = performance.now();
    if (!target) await recoverDiscoveryLeases(this.db);
    signal?.throwIfAborted();
    const task = await this.claim(owner, target);
    if (!task) return false;
    return withTaskCalls(task.id, () => this.#runClaimed(task, { owner, started, signal }));
  }
  async #runClaimed(
    task: DiscoveryTask,
    { owner, started, signal }: { owner: string; started: number; signal?: AbortSignal },
  ): Promise<boolean> {
    const budgetEndsAt = started + this.settings.interactive_timeout_seconds * 1000;
    const heartbeat = maintainLease(
      () => this.queue.heartbeat(task.id, owner, task.workspace_id, task.attempt_count),
      this.settings.heartbeat_interval_seconds * 1000,
      (error) =>
        logLaneFault(
          logger,
          {
            event: 'discovery_heartbeat_failed',
            lane: DISCOVERY_LANE.table,
            kind: RESEARCH,
            error,
          },
          { task_id: task.id },
        ),
    );
    const executionSignal = leaseSignal(heartbeat.signal, signal);
    const checkCancelled = () => executionSignal.throwIfAborted();
    const fetcher: WebsiteFetcher = async (url, options) => {
      checkCancelled();
      return controlledFetcher(this.db, this.dependencies.fetcher)(url, {
        ...options,
        signal: leaseSignal(executionSignal, options?.signal),
      });
    };
    let phase = 'claimed';
    try {
      const row = await discoveryRow(this.db, task.workspace_id, task.discovery_id);
      if ([cfg.discovery_status_ready, cfg.discovery_status_project_created].includes(row.status)) {
        await this.finish(task, owner, null, null);
        return true;
      }
      const input = discoveryCreate.parse(row.input_data);
      phase = 'opening_website';
      await this.progress(task, owner, phase, 0);
      const inWorkspace = <T>(run: () => T) => interpretingFor(task.workspace_id, run);
      const site = await inWorkspace(() => resolveSite(input.website_url, fetcher));
      checkCancelled();
      const homepageRead = site.page ? 1 : 0;
      phase = 'understanding_business';
      await this.progress(task, owner, phase, 1, homepageRead, site);
      const dependencies: Parameters<typeof researchBrand>[2] = {
        ...this.dependencies,
        meter: (this.dependencies.meter ?? ((workspaceId) => meterFor(this.db, workspaceId)))(
          task.workspace_id,
        ),
        fetcher,
        signal: executionSignal,
        budgetEndsAt,
        checkCancelled,
        transport: async (url, options) => {
          checkCancelled();
          return (this.dependencies.transport ?? fetch)(url, {
            ...options,
            signal: leaseSignal(executionSignal, options?.signal),
          });
        },
        onCompetitors: async () => {
          checkCancelled();
          phase = 'finding_competitors';
          await this.progress(task, owner, phase, 2, homepageRead);
        },
      };
      const result = await inWorkspace(() => researchBrand(input, site, dependencies));
      checkCancelled();
      await this.finish(task, owner, result, null);
    } catch (error) {
      if (heartbeat.signal.aborted) return true;
      logLaneFailure(DISCOVERY_LANE.table, task, {
        phase,
        kind: RESEARCH,
        startedAt: started,
        attempt: task.attempt_count + 1,
        error,
        code: error instanceof FetchError ? error.code : failureCode(error),
        facts: failureFields(error),
      });
      await this.finish(task, owner, null, stoppedOr(error, signal));
    } finally {
      await heartbeat.stop();
    }
    return true;
  }
  async progress(
    task: DiscoveryTask,
    owner: string,
    phase: string,
    steps: number,
    pages = 0,
    site?: { url: string; domain: string },
  ) {
    await this.db.transaction().execute(async (trx) => {
      if (!(await this.#held(trx, task, owner))) throw new Error('lease_lost');
      const row = await discoveryRow(trx, task.workspace_id, task.discovery_id, true);
      if (!(await this.#held(trx, task, owner))) throw new Error('lease_lost');
      await trx
        .updateTable('brand_discoveries')
        .set({
          status: cfg.discovery_status_running,
          stage: phase,
          progress: JSON.stringify(discoveryProgress(phase, steps, pages)),
          ...(site
            ? {
                input_data: JSON.stringify({
                  ...jsonObject(row.input_data, 'discovery.input_data'),
                  website_url: site.url,
                }),
                domains: JSON.stringify([site.domain]),
              }
            : {}),
          updated_at: new Date(),
        })
        .where('id', '=', row.id)
        .where('workspace_id', '=', task.workspace_id)
        .execute();
    });
  }
  async finish(task: DiscoveryTask, owner: string, result: Result | null, error: unknown) {
    await this.db.transaction().execute(async (trx) => {
      const held = await this.#held(trx, task, owner);
      if (!held) return;
      const row = await discoveryRow(trx, task.workspace_id, task.discovery_id, true);
      if (!(await this.#held(trx, task, owner))) return;
      const now = new Date();
      const { attempt, retry, retrySeconds } = settlement(error, held, {
        now,
        backoffSeconds: this.settings.failure_backoff_max_seconds,
      });
      if (result) {
        await trx
          .insertInto('brand_research_snapshots')
          .values({
            id: randomUUID(),
            workspace_id: task.workspace_id,
            discovery_id: row.id,
            research_version: cfg.brand_discovery_version,
            provider: result.provider,
            model: result.model,
            method: 'first_party+keenable_search+structured_models',
            extracted_fields: JSON.stringify(result.snapshot),
            field_confidence: JSON.stringify(result.profile.field_confidence),
            warnings: JSON.stringify(result.warnings),
            created_at: now,
          })
          .execute();
        await trx
          .updateTable('brand_discoveries')
          .set({
            status: cfg.discovery_status_ready,
            stage: 'review',
            profile: JSON.stringify(result.profile),
            competitors: JSON.stringify(result.competitors),
            warnings: JSON.stringify(result.warnings),
            error_code: '',
            error_detail: '',
            progress: JSON.stringify(
              discoveryProgress(
                'preparing_review',
                cfg.discovery_progress_total_steps - 1,
                result.pagesRead,
                result.competitors.length,
              ),
            ),
            updated_at: now,
          })
          .where('id', '=', row.id)
          .where('workspace_id', '=', task.workspace_id)
          .execute();
      } else if (
        error != null &&
        !retry &&
        ![cfg.discovery_status_ready, cfg.discovery_status_project_created].includes(row.status)
      ) {
        await trx
          .updateTable('brand_discoveries')
          .set({
            status: cfg.discovery_status_failed,
            stage: 'failed',
            error_code: failureCode(error),
            error_detail: 'Brand research could not complete',
            warnings: JSON.stringify(['research_degraded']),
            updated_at: now,
          })
          .where('id', '=', row.id)
          .where('workspace_id', '=', task.workspace_id)
          .execute();
      }
      const finalized = await trx
        .updateTable('brand_discovery_tasks')
        .set({
          status: terminalStatus(retry, error),
          attempt_count: attempt,
          completed_at: retry ? null : now,
          available_at: retry ? new Date(now.getTime() + retrySeconds * 1000) : now,
          lease_owner: null,
          lease_expires_at: null,
          error_code: error != null ? failureCode(error) : '',
          error_detail: error != null ? 'Brand research could not complete' : '',
          updated_at: now,
        })
        .where('id', '=', task.id)
        .where('workspace_id', '=', task.workspace_id)
        .where('lease_owner', '=', owner)
        .where('status', '=', policy.task_queue.statuses.running)
        .where('lease_expires_at', '>', sql<Date>`clock_timestamp()`)
        .executeTakeFirst();
      if (finalized.numUpdatedRows !== 1n) throw new Error('lease_lost');
    });
  }

  async runUntilIdle(signal?: AbortSignal) {
    const owner = `brand-discovery-drain:${randomUUID()}`;
    const deadline = performance.now() + queueRecovery.drainBudgetSeconds * 1000;
    let count = 0;
    while (
      count < policy.task_queue.max_drain_batches &&
      !signal?.aborted &&
      performance.now() < deadline
    ) {
      if (!(await this.runOnce(owner))) break;
      count++;
    }
    return count;
  }
}
