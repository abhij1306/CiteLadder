import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { sql } from 'kysely';

import { ConfigError } from '../config/config-error.ts';
import { policy } from '../config.ts';
import { interpretingFor } from '../site-health/analysis/off-thread.ts';
import type { WorkerSettings } from '../config/analytics.ts';
import type { Database } from '../db/database.ts';
import { failureFacts, getLogger } from '../logging.ts';
import { recoverAnalyticsLeases } from '../queue/analytics-recovery.ts';
import { isQueryTimeout, isTransientDatabaseError } from '../db/errors.ts';
import {
  TaskCancelledError,
  TaskRuntimeExceededError,
  TerminalExecutorError,
  type Executor,
  type TaskSettlement,
} from '../queue/executor.ts';
import { maintainLease } from '../queue/heartbeat.ts';
import { logLaneFailure, logLaneFault } from '../queue/lane-log.ts';
import {
  ANALYTICS_LANE,
  suspectFilter,
  TaskQueue,
  type ClaimFilter,
  type ClaimScope,
  type QueueTask,
  type Suspects,
} from '../queue/task-queue.ts';
import {
  ANALYTICS_KIND_NAMES,
  ANALYTICS_KINDS,
  ANALYTICS_LEASE_TTL_SECONDS,
  ANALYTICS_MAX_RUNTIME_SECONDS,
  ANALYTICS_PARALLEL_KINDS,
  ANALYTICS_LONG_PROVIDER_KINDS,
  ANALYTICS_PROVIDER_WAIT_KINDS,
} from './analytics-kinds.ts';
import { databaseFaultRetrySeconds, withTaskCalls } from '../queue/task-calls.ts';
import { errorOf } from '../errors.ts';
import { compensateTerminalTasks } from './terminal-compensation.ts';

const logger = getLogger('workers.analytics');
const { statuses } = policy.task_queue;
const ERROR_DETAIL_LIMIT = 2000;

export const EXECUTORS: Readonly<Record<string, Executor>> = Object.fromEntries(
  Object.entries(ANALYTICS_KINDS).map(([kind, { run }]) => [kind, run]),
);

class ExecutorNotWiredError extends Error {}

const detail = (error: Error) => [...String(error.message)].slice(0, ERROR_DETAIL_LIMIT).join('');

export function retryDelayMs(
  attempt: number,
  settings: Pick<WorkerSettings, 'retryDelaySeconds' | 'retryMaxDelaySeconds'>,
  random: () => number = Math.random,
): number {
  const exponential = settings.retryDelaySeconds * 2 ** Math.max(0, attempt - 1);
  const capped = Math.min(settings.retryMaxDelaySeconds, exponential);
  return Math.round(capped * 1000 * (0.5 + random() / 2));
}

type Hold = { code: string; until: Date };

function heldTask(
  error: Error | null,
  { stopped, task, now }: { stopped: boolean; task: QueueTask; now: Date },
): Hold | null {
  const expired = policy.task_queue.lease_expired_error;
  const held = (code: string) => (task.error_code === expired ? expired : code);
  if (stopped) return { code: held(policy.task_queue.runner_stopped_error), until: now };
  const wait = databaseFaultRetrySeconds(error, { since: task.created_at, at: now });
  if (wait === null) return null;
  return {
    code: held(policy.analytics.retry_error),
    until: new Date(now.getTime() + wait * 1000),
  };
}

const logFault = (task: QueueTask, event: string, error: unknown) =>
  logLaneFault(
    logger,
    { event, lane: ANALYTICS_LANE.table, kind: task.task_kind, error },
    { task_id: task.id },
  );

function slowFailureCode(error: Error) {
  if (isQueryTimeout(error)) return policy.analytics.query_timeout_error;
  if (error instanceof TaskRuntimeExceededError) return policy.analytics.runtime_exceeded_error;
  return null;
}

function taskOutcome(
  error: Error | null,
  attempt: number,
  maxAttempts: number,
  now: Date,
  settings: WorkerSettings,
) {
  if (error === null)
    return { status: statuses.succeeded, completed_at: now, error_code: '', error_detail: '' };
  if (error instanceof ExecutorNotWiredError || error instanceof TerminalExecutorError)
    return {
      status: statuses.failed,
      completed_at: now,
      error_code:
        error instanceof TerminalExecutorError
          ? error.code
          : policy.analytics.executor_not_wired_error,
      error_detail: detail(error),
    };
  const repeatedCode = attempt >= 2 ? slowFailureCode(error) : null;
  if (repeatedCode !== null)
    return {
      status: statuses.failed,
      completed_at: now,
      error_code: repeatedCode,
      error_detail: detail(error),
    };
  if (attempt < maxAttempts)
    return {
      status: statuses.retry_wait,
      available_at: new Date(now.getTime() + retryDelayMs(attempt, settings)),
      error_code: policy.analytics.retry_error,
      error_detail: detail(error),
    };
  return {
    status: statuses.failed,
    completed_at: now,
    error_code: policy.task_queue.max_attempts_error,
    error_detail: detail(error),
  };
}

type Slots = {
  running: Map<string, { task: QueueTask; done: Promise<unknown> }>;
  claims: number;
  settled: number;
  settledAtEmptyClaim: number;
  recoverAt: number;
};

const lockScope = (task: Pick<QueueTask, 'project_id' | 'workspace_id'>) =>
  task.project_id ?? task.workspace_id;

function runnableBeside(
  running: readonly QueueTask[],
  concurrency: number,
): ClaimFilter | undefined {
  if (!running.length) return undefined;
  const waiting = running.filter((task) => ANALYTICS_KINDS[task.task_kind]?.waitsOnProvider);
  const excluded = waiting.length >= concurrency - 1 ? ANALYTICS_PROVIDER_WAIT_KINDS : [];
  const occupied = running
    .filter((task) => !ANALYTICS_KINDS[task.task_kind]?.parallelPerProject)
    .map(lockScope);
  const inLongRun = waiting
    .filter((task) => ANALYTICS_LONG_PROVIDER_KINDS.includes(task.task_kind))
    .map((task) => task.workspace_id);
  return (column) => {
    const kind = column('task_kind');
    const scope = sql`coalesce(${column('project_id')}, ${column('workspace_id')})`;
    return sql<boolean>`${kind} <> all(${excluded}::text[])
      and not (${kind} = any(${ANALYTICS_LONG_PROVIDER_KINDS}::text[])
        and ${column('workspace_id')} = any(${inLongRun}::uuid[]))
      and (${kind} = any(${ANALYTICS_PARALLEL_KINDS}::text[])
        or ${scope} <> all(${occupied}::uuid[]))`;
  };
}

async function settledOr(running: readonly Promise<unknown>[], pollSeconds: number | null) {
  if (pollSeconds === null) return Promise.race(running);
  const poll = new AbortController();
  try {
    return await Promise.race([
      ...running,
      sleep(pollSeconds * 1000, undefined, { signal: poll.signal }).catch(() => undefined),
    ]);
  } finally {
    poll.abort();
  }
}

export class AnalyticsWorker {
  readonly owner: string;
  readonly #db: Database;
  readonly #queue: TaskQueue;
  readonly #settings: WorkerSettings;
  readonly #executors: Readonly<Record<string, Executor>>;
  readonly #scope?: ClaimScope;
  readonly #signal?: AbortSignal;
  readonly #kindNames: readonly string[];
  readonly #suspects?: Suspects;
  readonly #concurrency: number;

  constructor(
    db: Database,
    settings: WorkerSettings,
    options: {
      owner?: string;
      executors?: Readonly<Record<string, Executor>>;
      taskScope?: ClaimScope;
      signal?: AbortSignal;
      kinds?: readonly string[];
      suspects?: Suspects;
      leaseDb?: Database;
      concurrency?: number;
    } = {},
  ) {
    if (
      Object.values(ANALYTICS_LEASE_TTL_SECONDS).some(
        (lease) => settings.heartbeatIntervalSeconds >= lease,
      )
    ) {
      throw new ConfigError('heartbeat_interval_seconds must be shorter than every lease TTL');
    }
    this.#db = db;
    this.#settings = settings;
    this.#queue = new TaskQueue(db, ANALYTICS_LANE, {
      leaseTtlSeconds: settings.leaseTtlSeconds,
      leaseTtlSecondsByKind: ANALYTICS_LEASE_TTL_SECONDS,
      leaseDb: options.leaseDb,
    });
    this.#kindNames = options.kinds ?? ANALYTICS_KIND_NAMES;
    this.#suspects = options.suspects;
    this.#executors = options.executors ?? EXECUTORS;
    this.#scope = options.taskScope;
    this.#signal = options.signal;
    this.#concurrency = options.concurrency ?? 1;
    this.owner = options.owner ?? `analytics-worker-ts-${randomBytes(6).toString('hex')}`;
  }

  runOnce(): Promise<number> {
    return this.#drain({ canClaim: () => true, maxTasks: this.#concurrency });
  }

  drain(canClaim: () => boolean): Promise<number> {
    return this.#drain({ canClaim, maxTasks: Infinity });
  }

  async #drain(options: { canClaim: () => boolean; maxTasks: number }): Promise<number> {
    const slots: Slots = {
      running: new Map(),
      claims: 0,
      settled: 0,
      settledAtEmptyClaim: -1,
      recoverAt: 0,
    };
    const { running } = slots;
    const canClaim = () =>
      slots.claims < options.maxTasks && options.canClaim() && !this.#signal?.aborted;
    try {
      for (;;) {
        await this.#fill(slots, canClaim).catch((error: unknown) => {
          // NOSONAR
          if (!running.size || !isTransientDatabaseError(error)) throw error;
          logger.warning('analytics_claim_interrupted', failureFacts(error));
        });
        if (!running.size) {
          if (canClaim() && slots.settledAtEmptyClaim !== slots.settled) continue;
          return slots.claims;
        }
        const refillable = canClaim() && running.size < this.#concurrency;
        await settledOr(
          // NOSONAR
          [...running.values()].map((held) => held.done),
          refillable ? this.#settings.pollIntervalSeconds : null,
        );
      }
    } finally {
      await Promise.all([...running.values()].map((held) => held.done));
    }
  }

  async #fill(slots: Slots, canClaim: () => boolean) {
    const { running } = slots;
    if (canClaim() && performance.now() >= slots.recoverAt) {
      await this.#recover();
      slots.recoverAt = performance.now() + (this.#settings.leaseTtlSeconds * 1000) / 4;
    }
    while (canClaim() && running.size < this.#concurrency) {
      const settledBefore = slots.settled;
      const task = await this.#claimBeside([...running.values()].map((held) => held.task)); // NOSONAR
      if (!task && slots.settled !== settledBefore) continue;
      if (!task) {
        slots.settledAtEmptyClaim = settledBefore;
        return;
      }
      slots.claims += 1;
      const done = withTaskCalls(task.id, () => this.#execute(task)).finally(() => {
        slots.settled += 1;
        running.delete(task.id);
      });
      running.set(task.id, { task, done });
    }
  }

  async #recover() {
    await recoverAnalyticsLeases(this.#db, this.#settings.leaseReclaimBatchSize, this.#scope);
    await compensateTerminalTasks(this.#db, this.#scope).catch((error: unknown) =>
      logger.exception('analytics_terminal_compensation_failed', error),
    );
  }

  async #claimBeside(running: readonly QueueTask[]): Promise<QueueTask | undefined> {
    const [task] = await this.#queue.claim({
      owner: this.owner,
      kinds: this.#kinds(),
      scope: this.#scope,
      suspects: this.#suspects,
      where: runnableBeside(running, this.#concurrency),
      limit: 1,
    });
    return task;
  }

  nextDue(): Promise<Date | null> {
    const suspects = this.#suspects;
    return this.#queue.nextDue(
      this.#kinds(),
      suspects ? suspectFilter(suspects)(sql.ref) : undefined,
    );
  }

  #kinds(): readonly string[] {
    return this.#scope ? Object.keys(this.#executors) : this.#kindNames;
  }

  #stopped(error: Error | null): error is Error {
    return (
      error !== null &&
      this.#signal?.aborted === true &&
      (error instanceof TaskCancelledError ||
        error.name === 'AbortError' ||
        error.name === 'TimeoutError')
    );
  }

  async runUntilIdle(maxBatches = 1000, signal?: AbortSignal): Promise<number> {
    let total = 0;
    const deadline = performance.now() + this.#settings.drainBudgetSeconds * 1000;
    for (let batch = 0; batch < maxBatches; batch += 1) {
      if (signal?.aborted || performance.now() >= deadline) break;
      const ran = await this.runOnce();
      if (ran === 0) break;
      total += ran;
    }
    return total;
  }

  async #execute(claimed: QueueTask): Promise<void> {
    const startedAt = performance.now();
    let started = false;
    try {
      if (await this.#queue.isTerminal(claimed.id, claimed.workspace_id)) return;
      if (!(await this.#queue.markRunning(claimed.id, this.owner, claimed.attempt_count))) return;
      started = true;
      await this.#finalize(claimed, await this.#run(claimed), startedAt);
    } catch (error) {
      logFault(claimed, 'analytics_task_crashed', error);
      if (started)
        await this.#finalize(claimed, errorOf(error), startedAt).catch((settleError: unknown) =>
          logFault(claimed, 'analytics_task_settle_failed', settleError),
        );
    }
  }

  async #run(claimed: QueueTask): Promise<Error | TaskSettlement | null> {
    const executor = Object.hasOwn(this.#executors, claimed.task_kind)
      ? this.#executors[claimed.task_kind]
      : undefined;
    const heartbeat = maintainLease(
      () =>
        this.#queue.heartbeat(claimed.id, this.owner, claimed.workspace_id, claimed.attempt_count),
      Math.max(1, this.#settings.heartbeatIntervalSeconds) * 1000,
      (error) => logFault(claimed, 'analytics_heartbeat_failed', error),
    );
    try {
      if (executor === undefined) {
        throw new ExecutorNotWiredError(
          `analytics task kind '${claimed.task_kind}' has no registered executor`,
        );
      }
      this.#signal?.throwIfAborted();
      const started = performance.now();
      const limitSeconds =
        ANALYTICS_MAX_RUNTIME_SECONDS[claimed.task_kind] ?? this.#settings.taskMaxRuntimeSeconds;
      const context = {
        db: this.#db,
        maxAttempts: this.#settings.taskMaxAttempts,
        checkCancelled: async (boundary: string) => {
          if (this.#signal?.aborted)
            throw new TaskCancelledError(
              `analytics task ${claimed.id} stopped with the runner at the ${boundary} boundary`,
            );
          if (performance.now() - started > limitSeconds * 1000)
            throw new TaskRuntimeExceededError(
              `analytics task ${claimed.task_kind} ran past ${limitSeconds}s at the ${boundary} boundary`,
            );
          if (
            heartbeat.signal.aborted ||
            (await this.#queue.isTerminal(claimed.id, claimed.workspace_id))
          ) {
            throw new TaskCancelledError(
              `analytics task ${claimed.id} reached a terminal status; stopping at the ${boundary} boundary`,
            );
          }
        },
      };
      const settlement = await interpretingFor(claimed.workspace_id, () =>
        executor(claimed, context),
      );
      return settlement ?? null;
    } catch (error) {
      return errorOf(error);
    } finally {
      await heartbeat.stop();
    }
  }

  async #finalize(
    claimed: QueueTask,
    result: Error | TaskSettlement | null,
    startedAt: number,
  ): Promise<boolean> {
    const taskId = claimed.id;
    const settled = await this.#db.transaction().execute(async (trx) => {
      const row = await this.#queue.fence(trx, claimed, this.owner);
      if (row === undefined) return null;
      const now = new Date();
      const error = result === null || result instanceof Error ? result : result.error;
      if (result !== null && !(result instanceof Error)) await result.persist(trx);
      const hold = heldTask(error, { stopped: this.#stopped(error), task: row, now });
      const attempt = hold ? row.attempt_count : row.attempt_count + 1;
      const outcome =
        error && hold
          ? {
              status: statuses.retry_wait,
              available_at: hold.until,
              error_code: hold.code,
              error_detail: detail(error),
            }
          : taskOutcome(error, attempt, row.max_attempts, now, this.#settings);
      await trx
        .updateTable('analytics_tasks')
        .set({
          ...outcome,
          attempt_count: attempt,
          lease_owner: null,
          lease_expires_at: null,
          updated_at: now,
        })
        .where('id', '=', taskId)
        .execute();
      return { error, attempt, outcome };
    });
    if (settled === null) return false;
    if (settled.error !== null)
      logLaneFailure(ANALYTICS_LANE.table, claimed, {
        phase: claimed.task_kind,
        startedAt,
        attempt: settled.attempt,
        outcome: settled.outcome.status === statuses.failed ? 'failed' : 'retry',
        error: settled.error,
        code: settled.outcome.error_code,
      });
    return true;
  }
}
