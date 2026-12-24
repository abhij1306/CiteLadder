import { randomBytes } from 'node:crypto';
import type { Database } from '../db/database.ts';
import { isTransientDatabaseError } from '../db/errors.ts';
import { failureFacts, getLogger } from '../logging.ts';
import {
  AuditQueue,
  ownedAuditTask,
  parkAuditTask,
  wakeCapacityWaiters,
  type AuditTask,
  type ClaimedAuditTask,
} from '../queue/audit-queue.ts';
import { leaseSignal, maintainLease } from '../queue/heartbeat.ts';
import { logLaneFailure } from '../queue/lane-log.ts';
import { AUDIT_LANE } from '../queue/task-queue.ts';
import { ProviderError } from '../providers/errors.ts';
import { executeAnswer } from '../answer-engines/execute.ts';
import {
  acquireCapacity,
  awaitSlot,
  releaseCapacity,
  type CapacityDecision,
} from '../providers/capacity.ts';
import { loadExecutionContext, type ExecutionContext } from './execution-context.ts';
import { auditPolicy, type AuditRuntime } from './config.ts';
import type { SettingSource } from '../config/settings.ts';
import { auditEvent } from './state.ts';
import { parkInterruptedTask } from './interrupted-task.ts';
import { repairOwnedCompletion } from './maintenance.ts';
import type {
  DispatchState,
  PhaseDeps,
  ProjectionOwners,
  SurfaceAdapter,
} from './surfaces/adapter.ts';
import { surfaceAdapter } from './surfaces/index.ts';

export type { ProjectionOwners } from './surfaces/adapter.ts';

const logger = getLogger('workers.audit');

export class AuditWorker {
  readonly owner: string;
  readonly #db: Database;
  readonly #queue: AuditQueue;
  readonly #runtime: AuditRuntime;
  readonly #key: string;
  readonly #projections: ProjectionOwners;
  readonly #deps: Omit<PhaseDeps, 'owner'>;
  readonly #taskScope: { workspaceId: string; auditId: string } | undefined;
  readonly #now: () => Date;
  readonly #taskFailures: 'throw' | 'log';
  constructor(
    db: Database,
    runtime: AuditRuntime,
    encryptionKey: string,
    projections: ProjectionOwners,
    options: {
      owner?: string;
      send?: typeof fetch;
      execute?: typeof executeAnswer;
      taskScope?: { workspaceId: string; auditId: string };
      now?: () => Date;
      env?: SettingSource;
      taskFailures?: 'throw' | 'log';
    } = {},
  ) {
    this.#db = db;
    this.#runtime = runtime;
    this.#key = encryptionKey;
    this.#projections = projections;
    this.#taskScope = options.taskScope;
    this.#now = options.now ?? (() => new Date());
    this.#taskFailures = options.taskFailures ?? 'throw';
    this.owner = options.owner ?? `audit-worker-ts-${randomBytes(6).toString('hex')}`;
    this.#queue = new AuditQueue(db, runtime.audits.lease_ttl_seconds, this.#now);
    this.#deps = {
      db,
      runtime,
      now: this.#now,
      send: options.send ?? globalThis.fetch,
      executeAnswer: options.execute ?? executeAnswer,
      derivation: async (context, result) =>
        projections.prepare ? projections.prepare(context, result) : projections.execution,
    };
  }
  nextDue() {
    return this.#queue.nextDue();
  }
  async runOnce(signal?: AbortSignal) {
    if (signal?.aborted) return 0;
    const tasks = await this.#queue.claim(
      this.owner,
      this.#runtime.audits.worker_concurrency,
      this.#taskScope,
    );
    const settled = await Promise.allSettled(tasks.map((task) => this.#execute(task, signal)));
    const failure = settled.find(
      (result): result is PromiseRejectedResult => result.status === 'rejected',
    );
    if (failure) throw failure.reason;
    return tasks.length;
  }
  async drain(canAdmit: () => boolean, signal?: AbortSignal) {
    const limit = this.#runtime.audits.worker_concurrency;
    const inFlight = new Set<Promise<void>>();
    const failures: unknown[] = [];
    let claimed = 0;
    let queued = true;
    const refill = async () => {
      let tasks: ClaimedAuditTask[];
      try {
        tasks = await this.#queue.claim(this.owner, limit - inFlight.size, this.#taskScope);
      } catch (error) {
        failures.push(error);
        return;
      }
      queued = tasks.length > 0;
      claimed += tasks.length;
      for (const task of tasks) {
        const running: Promise<void> = this.#execute(task, signal)
          .catch((error: unknown) => {
            if (this.#taskFailures === 'throw') failures.push(error);
            else
              logger.warning('audit_task_unsettled', { task_id: task.id, ...failureFacts(error) });
          })
          .finally(() => inFlight.delete(running));
        inFlight.add(running);
      }
    };
    const admit = () => queued && !failures.length && !signal?.aborted && canAdmit();
    if (admit()) await refill();
    while (inFlight.size) {
      await Promise.race(inFlight); // NOSONAR
      if (admit()) await refill(); // NOSONAR
    }
    if (failures.length) throw failures[0];
    return claimed;
  }
  async #execute(lease: ClaimedAuditTask, signal?: AbortSignal) {
    const startedAt = performance.now();
    const deps: PhaseDeps = { ...this.#deps, owner: lease.lease_owner };
    let claimed: AuditTask = lease;
    const heartbeat = maintainLease(
      () => this.#queue.heartbeat(claimed, deps.owner),
      Math.max(1, this.#runtime.audits.heartbeat_interval_seconds) * 1000,
      () => logger.info('audit_heartbeat_failed', { task_id: claimed.id }),
    );
    const dispatchSignal = leaseSignal(heartbeat.signal, signal);
    const adapter = surfaceAdapter(claimed.logical_engine);
    let context: ExecutionContext | null = null;
    const dispatch: DispatchState = { handed: false, started: false };
    let settles = true;
    try {
      if (await repairOwnedCompletion(this.#db, claimed, deps.owner, this.#now())) return;
      const running = await this.#queue.markRunning(claimed, deps.owner, false);
      if (!running) {
        settles = false;
        return;
      }
      claimed = running.task;
      if ((await this.#checkDeadline(deps, adapter, claimed)).expired) return;
      context = await this.#loadContext(deps, adapter, claimed);
      if (!context) return;
      const { expired, recovery } = await this.#checkDeadline(deps, adapter, claimed, context);
      if (expired) return;
      const capacity = adapter.capacity(claimed, context);
      const decision = await acquireCapacity(this.#db, capacity, this.#runtime, this.#now());
      if (!decision.acquired) {
        await this.#parkCapacity(deps.owner, claimed, decision, recovery);
        settles = false;
        return;
      }
      settles = await this.#dispatchLeased(
        deps,
        adapter,
        claimed,
        context,
        capacity,
        dispatch,
        dispatchSignal,
      );
    } catch (error) {
      logLaneFailure(AUDIT_LANE.table, claimed, {
        phase: dispatch.started ? 'dispatch' : 'prepare',
        startedAt,
        error,
        facts: { engine: claimed.logical_engine },
      });
      if (!dispatch.handed && isTransientDatabaseError(error)) {
        settles = await this.#settleInterrupted(deps, adapter, claimed);
        return;
      }
      await adapter.fail(deps, {
        task: claimed,
        context,
        failure: {
          kind: 'internal',
          error,
          dispatched: dispatch.started,
        },
      });
    } finally {
      await heartbeat.stop();
      if (settles) await this.#finalize(claimed);
    }
  }
  async #finalize(task: AuditTask) {
    try {
      await this.#projections.finalize(task.workspace_id, task.audit_id);
    } catch (error) {
      logger.warning('audit_finalize_failed', {
        audit_id: task.audit_id,
        task_id: task.id,
        ...failureFacts(error),
      });
    }
  }
  async #dispatchLeased(
    deps: PhaseDeps,
    adapter: SurfaceAdapter,
    claimed: AuditTask,
    context: ExecutionContext,
    capacity: ExecutionContext['capacity'],
    dispatch: DispatchState,
    signal: AbortSignal,
  ) {
    try {
      const live = await this.#db
        .transaction()
        .execute((trx) => ownedAuditTask(trx, claimed, deps.owner));
      if (!live || signal.aborted) return false;
      if (!(await this.#queue.markRunning(claimed, deps.owner))) return false;
      dispatch.handed = true;
      await adapter.dispatch(deps, { context, state: dispatch, signal });
      return true;
    } catch (error) {
      if (error instanceof ProviderError) dispatch.rateError = error;
      throw error;
    } finally {
      const waiters = await releaseCapacity(
        this.#db,
        capacity,
        this.#runtime,
        {
          rateLimited: dispatch.rateError?.code === 'rate_limit',
          retryAfterSeconds: dispatch.rateError?.retryAfterSeconds,
        },
        this.#now(),
      );
      await wakeCapacityWaiters(this.#db, waiters, this.#now());
    }
  }
  async #loadContext(deps: PhaseDeps, adapter: SurfaceAdapter, claimed: AuditTask) {
    try {
      return await loadExecutionContext(
        this.#db,
        claimed,
        deps.owner,
        this.#runtime,
        this.#key,
        this.#now(),
      );
    } catch (error) {
      if (isTransientDatabaseError(error)) throw error;
      const safe =
        error instanceof ProviderError
          ? error
          : new ProviderError(auditPolicy.constants.error_no_connection);
      await adapter.fail(deps, {
        task: claimed,
        context: null,
        failure: {
          kind: 'context_unavailable',
          error: safe,
        },
      });
      return null;
    }
  }
  async #settleInterrupted(deps: PhaseDeps, adapter: SurfaceAdapter, claimed: AuditTask) {
    const outcome = await parkInterruptedTask(this.#db, {
      claimed,
      owner: deps.owner,
      bounds: {
        at: this.#now(),
        maxRunSeconds: this.#runtime.audits.max_run_seconds,
        recoveryDeadline: adapter.recoveryDeadline(claimed),
      },
    });
    if (outcome === 'parked' || outcome === 'lost') return false;
    await adapter.fail(deps, { task: claimed, context: null, failure: { kind: outcome } });
    return true;
  }
  async #checkDeadline(
    deps: PhaseDeps,
    adapter: SurfaceAdapter,
    claimed: AuditTask,
    context?: ExecutionContext,
  ) {
    const task = context?.task ?? claimed;
    const recovery = adapter.recoveryDeadline(task);
    if (recovery && this.#now() >= recovery) {
      await adapter.fail(deps, {
        task: claimed,
        context: context ?? null,
        failure: {
          kind: 'recovery_deadline',
        },
      });
      return { expired: true, recovery };
    }
    const startedAt = context?.audit.started_at;
    const runExpired =
      !recovery &&
      !task.provider_submission_ref &&
      startedAt &&
      this.#now().getTime() - startedAt.getTime() >= context.maxRunSeconds * 1000;
    if (!runExpired) return { expired: false, recovery };
    await adapter.fail(deps, {
      task: claimed,
      context: context ?? null,
      failure: {
        kind: 'run_deadline',
      },
    });
    return { expired: true, recovery };
  }
  #parkCapacity(
    owner: string,
    task: AuditTask,
    decision: Extract<CapacityDecision, { acquired: false }>,
    deadline: Date | null,
  ) {
    const at = this.#now();
    const wait =
      decision.code === auditPolicy.constants.capacity_code_concurrency
        ? new Date(at.getTime() + this.#runtime.audits.capacity_wait_park_seconds * 1000)
        : decision.availableAt;
    const until = deadline && wait > deadline ? deadline : wait;
    return this.#db.transaction().execute(async (trx) => {
      const locked = await ownedAuditTask(trx, task, owner);
      if (!locked) return;
      const freed =
        decision.code === auditPolicy.constants.capacity_code_concurrency &&
        !(await awaitSlot(
          trx,
          {
            bucketId: decision.bucketId,
            taskId: task.id,
            attempt: locked.task.attempt_count + 1,
            until,
          },
          at,
        ));
      const available = freed ? at : until;
      await parkAuditTask(trx, locked.task, 'capacity_wait', available, at);
      await auditEvent(
        trx,
        { workspaceId: task.workspace_id, auditId: task.audit_id },
        auditPolicy.constants.event_task_capacity_wait,
        'task capacity wait',
        {
          task_id: task.id,
          attempt: locked.task.attempt_count + 1,
          code: decision.code,
          pool_kind: decision.poolKind,
          available_at: available.toISOString(),
          retry_after_seconds: Math.max(0, (available.getTime() - at.getTime()) / 1000),
        },
        at,
      );
    });
  }
}
