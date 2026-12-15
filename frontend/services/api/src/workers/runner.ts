import { randomInt } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import type { ServiceConfig } from '../config.ts';
import { poolOptions } from '../db/database.ts';
import { isTransientDatabaseError } from '../db/errors.ts';
import type { PeersDue } from './site-health-worker.ts';
import { getLogger } from '../logging.ts';
import { DRAIN_LOCK, runnerLanes } from '../config/execution.ts';

export type RunnerLane = {
  name: string;
  run: (canAdmit: () => boolean, peersDue: PeersDue) => Promise<number | boolean | void>;
  nextDue?: () => Promise<Date | null>;
  group?: string;
  solo?: true;
  lead?: true;
  upkeepMs?: number;
};
const YIELD: PeersDue = () => Promise.resolve(true);
type DrainOptions = {
  signal: AbortSignal;
  deadline: number;
  now?: () => number;
  firstLane?: number;
  idlePollMs?: number;
  pause?: (ms: number, signal: AbortSignal) => Promise<unknown>;
  rss?: () => number;
};

export async function nextDueDelay(
  lanes: readonly RunnerLane[],
  wallClock: () => number = Date.now,
): Promise<number | null> {
  let earliest: number | null = null;
  for (const lane of lanes) {
    if (!lane.nextDue) continue;
    try {
      const due = await lane.nextDue(); // NOSONAR
      if (due && (earliest === null || due.getTime() < earliest)) earliest = due.getTime();
    } catch (error) {
      getLogger('workers.runner').exception('runner_next_due_failed', error, { lane: lane.name });
    }
  }
  return earliest === null ? null : Math.max(0, earliest - wallClock());
}

export class LaneFailures extends AggregateError {
  readonly lanes: ReadonlySet<string>;
  readonly tasks: number;
  constructor(options: {
    lanes: ReadonlySet<string>;
    errors: unknown[];
    tasks: number;
    message: string;
  }) {
    super(options.errors, options.message);
    this.lanes = options.lanes;
    this.tasks = options.tasks;
  }
}

type Pause = (ms: number, signal: AbortSignal) => Promise<unknown>;
type LaneState = {
  lane: RunnerLane;
  phase: 'ready' | 'running' | 'idle' | 'failed';
  started: number;
  ranAt: number;
  seen: number;
  failures: number;
  retryAt: number;
};
type Settlement = { state: LaneState; progress: number } | { state: LaneState; error: unknown };

class LaneTurns {
  readonly running = new Map<LaneState, Promise<Settlement>>();
  readonly failures: unknown[] = [];
  tasks = 0;
  readonly #states: LaneState[];
  readonly #canAdmit: () => boolean;
  readonly #canStart: () => boolean;
  readonly #now: () => number;
  #starts: number;
  #progress = 0;
  #wake = false;
  constructor(
    lanes: readonly RunnerLane[],
    first: number,
    clock: { canAdmit: () => boolean; canStart: () => boolean; now: () => number },
  ) {
    this.#canAdmit = clock.canAdmit;
    this.#canStart = clock.canStart;
    this.#now = clock.now;
    this.#starts = lanes.length;
    this.#states = lanes.map((lane, index) => ({
      lane,
      phase: 'ready',
      started: lane.lead ? -1 : (index - first + lanes.length) % lanes.length,
      ranAt: 0,
      seen: 0,
      failures: 0,
      retryAt: 0,
    }));
  }
  startReady() {
    const busy = new Set(
      this.#states.filter((s) => s.phase === 'running' && s.lane.group).map((s) => s.lane.group),
    );
    const ready = this.#states
      .filter((s) => s.phase === 'ready')
      .sort((a, b) => a.started - b.started);
    for (const state of ready) {
      if (!this.#canStart()) return;
      const group = state.lane.group;
      if (group && busy.has(group)) continue;
      if (group) busy.add(group);
      state.phase = 'running';
      state.started = this.#starts++;
      state.ranAt = this.#now();
      state.seen = this.#progress;
      this.running.set(state, settle(state, this.#canAdmit, this.#peersDue(state)));
    }
  }
  #peersDue(state: LaneState): PeersDue {
    const group = state.lane.group;
    if (!group) return YIELD;
    const peers = () =>
      this.#states.filter((s) => s !== state && s.phase !== 'failed' && s.lane.group === group);
    return async () => {
      for (const { lane } of peers()) {
        const due = await lane.nextDue?.(); // NOSONAR
        if (due && due.getTime() <= Date.now()) return true;
      }
      return false;
    };
  }
  async wakeIdle() {
    this.#wake = false;
    const now = this.#now();
    for (const state of this.#states) {
      if (state.phase !== 'idle' || state.retryAt > now) continue;
      if (await isDue(state, now)) state.phase = 'ready'; // NOSONAR
    }
  }
  retryDelay() {
    const now = this.#now();
    const waits = this.#states
      .filter((state) => state.phase === 'idle' && state.failures > 0)
      .map((state) => Math.max(0, state.retryAt - now));
    return waits.length ? Math.min(...waits) : null;
  }
  waiting() {
    const now = this.#now();
    return this.#states
      .filter((state) => state.phase !== 'failed' && state.retryAt <= now)
      .map((state) => state.lane);
  }
  async next(admitting: boolean, pollMs: number, pause: Pause, signal: AbortSignal) {
    const polling = admitting && this.#states.some((state) => state.phase === 'idle');
    const settled = await nextSettlement(this.running, polling ? pollMs : null, pause, signal);
    if (settled) this.record(settled);
    if (!settled || this.#wake) await this.wakeIdle();
  }
  lanes(phase?: LaneState['phase']) {
    return this.#states
      .filter((state) => (phase ? state.phase === phase : state.phase !== 'failed'))
      .map((state) => state.lane);
  }
  record(settled: Settlement) {
    const { state } = settled;
    this.running.delete(state);
    if ('error' in settled) {
      state.failures++;
      if (retriable(settled.error, state.failures)) {
        state.phase = 'idle';
        state.retryAt = this.#now() + laneRetryDelay(state.failures);
        getLogger('workers.runner').warning('runner_lane_transient_failure', {
          lane: state.lane.name,
          failures: state.failures,
          error_class: errorClass(settled.error),
        });
        return;
      }
      state.phase = 'failed';
      this.failures.push(settled.error);
      getLogger('workers.runner').exception('runner_lane_failed', settled.error, {
        lane: state.lane.name,
      });
    } else if (settled.progress) {
      state.failures = 0;
      this.tasks += settled.progress;
      this.#progress++;
      state.phase = 'ready';
      this.#wake = true;
    } else {
      state.failures = 0;
      state.phase = 'idle';
      if (this.#progress > state.seen) this.#wake = true;
    }
  }
}

async function isDue({ lane, failures, ranAt }: LaneState, now: number) {
  if (failures > 0 || !lane.nextDue) return true;
  if (lane.upkeepMs !== undefined && now - ranAt >= lane.upkeepMs) return true;
  try {
    const due = await lane.nextDue();
    return due !== null && due.getTime() <= Date.now();
  } catch (error) {
    getLogger('workers.runner').exception('runner_next_due_failed', error, { lane: lane.name });
    return true;
  }
}

const errorClass = (error: unknown) => (error instanceof Error ? error.name : typeof error);

function retriable(error: unknown, failures: number) {
  return isTransientDatabaseError(error) && failures < runnerLanes.transientFailureLimit;
}

export function laneRetryDelay(failures: number) {
  return Math.min(
    runnerLanes.transientRetryMaxMs,
    runnerLanes.transientRetryMs * 2 ** Math.max(0, failures - 1),
  );
}

async function runSolo(
  lanes: readonly RunnerLane[],
  { canAdmit, canStart }: { canAdmit: () => boolean; canStart: () => boolean },
): Promise<{ tasks: number; failed: RunnerLane[]; errors: unknown[] }> {
  const outcome: { tasks: number; failed: RunnerLane[]; errors: unknown[] } = {
    tasks: 0,
    failed: [],
    errors: [],
  };
  for (const lane of lanes) {
    try {
      let ran = 1;
      while (ran && canStart()) {
        ran = Number((await lane.run(canAdmit, YIELD)) ?? 0); // NOSONAR
        outcome.tasks += ran;
      }
    } catch (error) {
      if (isTransientDatabaseError(error)) {
        getLogger('workers.runner').warning('runner_lane_transient_failure', {
          lane: lane.name,
          failures: 1,
          error_class: errorClass(error),
        });
        continue;
      }
      outcome.failed.push(lane);
      outcome.errors.push(error);
      getLogger('workers.runner').exception('runner_lane_failed', error, { lane: lane.name });
    }
  }
  return outcome;
}

function memoryRoom(rss: () => number) {
  let full = false;
  return () => {
    if (full) return false;
    const used = rss();
    if (used < runnerLanes.admissionRssBytes) return true;
    getLogger('workers.runner').warning('runner_admission_memory_high', { rss: used });
    full = true;
    return false;
  };
}

export async function drainLanes(lanes: readonly RunnerLane[], options: DrainOptions) {
  const now = options.now ?? (() => performance.now());
  const hasRoom = memoryRoom(options.rss ?? (() => process.memoryUsage.rss()));
  const canAdmit = () => !options.signal.aborted && now() < options.deadline;
  const canStart = () => canAdmit() && hasRoom();
  const pause: Pause =
    options.pause ?? ((ms, signal) => sleep(ms, undefined, { signal }).catch(() => undefined));
  const pollMs = options.idlePollMs ?? runnerLanes.idlePollMs;
  const solo = await runSolo(
    lanes.filter((lane) => lane.solo),
    { canAdmit, canStart },
  );
  const shared = lanes.filter((lane) => !lane.solo);
  const turns = new LaneTurns(shared, options.firstLane ?? randomInt(Math.max(1, shared.length)), {
    canAdmit,
    canStart,
    now,
  });
  turns.tasks += solo.tasks;
  turns.failures.push(...solo.errors);
  const remaining = () => options.deadline - now();
  for (;;) {
    turns.startReady();
    if (turns.running.size) await turns.next(canStart(), pollMs, pause, options.signal); // NOSONAR
    else if (!canStart() || !(await waitForDue(turns, remaining, pollMs, pause, options.signal)))
      break; // NOSONAR
  }
  if (turns.failures.length)
    throw new LaneFailures({
      lanes: new Set([...solo.failed, ...turns.lanes('failed')].map((lane) => lane.name)),
      errors: turns.failures,
      tasks: turns.tasks,
      message: 'Runner lanes failed',
    });
  return turns.tasks;
}

async function waitForDue(
  turns: LaneTurns,
  remaining: () => number,
  pollMs: number,
  pause: Pause,
  signal: AbortSignal,
) {
  const due = await nextDueDelay(turns.waiting());
  const retry = turns.retryDelay();
  const waits = [due, retry].filter((ms) => ms !== null);
  const wait = waits.length ? Math.min(...waits) : null;
  const ms = idlePause(wait, remaining(), pollMs);
  if (ms === null) return false;
  await pause(ms, signal);
  await turns.wakeIdle();
  return true;
}

async function settle(
  state: LaneState,
  canAdmit: () => boolean,
  peersDue: PeersDue,
): Promise<Settlement> {
  try {
    return { state, progress: Number((await state.lane.run(canAdmit, peersDue)) ?? 0) };
  } catch (error) {
    return { state, error };
  }
}

async function nextSettlement(
  running: ReadonlyMap<LaneState, Promise<Settlement>>,
  pollMs: number | null,
  pause: Pause,
  signal: AbortSignal,
) {
  if (pollMs === null) return Promise.race(running.values());
  const poll = new AbortController();
  try {
    return await Promise.race([
      ...running.values(),
      pause(pollMs, AbortSignal.any([signal, poll.signal])).then(() => null),
    ]);
  } finally {
    poll.abort();
  }
}

export function idlePause(wait: number | null, remaining: number, pollMs: number) {
  if (wait === null || wait >= remaining) return null;
  const ms = Math.min(wait > 0 ? wait : 250, pollMs);
  return ms < remaining ? ms : null;
}

export type Exclusive = (drain: (signal: AbortSignal) => Promise<number>) => Promise<number>;

export function exclusiveDrain(
  config: ServiceConfig,
  options: Pick<DrainOptions, 'signal' | 'deadline' | 'now'>,
  waitMs = config.execution.drainLockWaitMs,
): Exclusive {
  const now = options.now ?? (() => performance.now());
  return async (drain) => {
    const lock = new pg.Client(poolOptions(config));
    const logger = getLogger('workers.runner');
    const lost = (event: string) => (error: unknown) => logger.exception(event, error);
    const lockLost = new AbortController();
    lock.on('error', (error: unknown) => {
      lockLost.abort();
      lost('runner_drain_lock_lost')(error);
    });
    try {
      await lock.connect();
      const until = Math.min(now() + waitMs, options.deadline);
      for (;;) {
        const { rows } = await lock.query<{ locked: boolean }>( // NOSONAR
          'select pg_try_advisory_lock(hashtextextended($1, 0)) as locked',
          [DRAIN_LOCK],
        );
        if (rows[0]?.locked) {
          break;
        }
        if (options.signal.aborted || now() >= until) {
          logger.info('runner_drain_active_elsewhere');
          return 0;
        }
        const pause = sleep(config.execution.drainLockPollMs, undefined, options);
        await pause.catch(() => undefined); // NOSONAR
      }
      try {
        return await drain(AbortSignal.any([options.signal, lockLost.signal]));
      } finally {
        await lock
          .query('select pg_advisory_unlock(hashtextextended($1, 0))', [DRAIN_LOCK])
          .catch(lost('runner_drain_unlock_failed'));
      }
    } finally {
      await lock.end().catch(() => undefined);
    }
  };
}

export async function runPeriodic(
  periodic: readonly RunnerLane[],
  options: Pick<DrainOptions, 'signal' | 'deadline' | 'now'>,
): Promise<unknown[]> {
  const failures: unknown[] = [];
  const logger = getLogger('workers.runner');
  const now = options.now ?? (() => performance.now());
  const canAdmit = () => !options.signal.aborted && now() < options.deadline;
  for (const phase of periodic) {
    if (options.signal.aborted || now() >= options.deadline) break;
    if (pendingPhases.has(phase)) {
      logger.warning('tick_phase_still_running', { phase: phase.name });
      continue;
    }
    const started = performance.now();
    const running = Promise.resolve().then(() => phase.run(canAdmit, YIELD));
    pendingPhases.add(phase);
    const settled = running.then(
      () => {
        logger.info('tick_phase_completed', {
          phase: phase.name,
          duration_ms: Math.round(performance.now() - started),
        });
        return null;
      },
      (error: unknown) => {
        logger.exception('tick_phase_failed', error, { phase: phase.name });
        return { error };
      },
    );
    runningPhases.add(settled);
    void settled.finally(() => {
      pendingPhases.delete(phase);
      runningPhases.delete(settled);
    });
    const outcome = await within(settled, options.deadline - now()); // NOSONAR
    if (outcome === OVERRAN) {
      logger.warning('tick_phase_overran', { phase: phase.name });
      break;
    }
    if (outcome) failures.push(outcome.error);
  }
  return failures;
}

const pendingPhases = new WeakSet<RunnerLane>();
const runningPhases = new Set<Promise<unknown>>();

export function phasesSettled() {
  return Promise.allSettled(runningPhases);
}
const OVERRAN = Symbol('overran');
const MAX_TIMER_MS = 2 ** 31 - 1;

async function within<T>(work: Promise<T>, ms: number): Promise<T | typeof OVERRAN> {
  if (!Number.isFinite(ms) || ms > MAX_TIMER_MS) return work;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const overran = new Promise<typeof OVERRAN>((resolve) => {
    timer = setTimeout(() => resolve(OVERRAN), Math.max(0, ms));
  });
  try {
    return await Promise.race([work, overran]);
  } finally {
    clearTimeout(timer);
  }
}

export async function tickAndDrain(
  owners: { lanes: RunnerLane[]; periodic: RunnerLane[] },
  options: DrainOptions,
  exclusive: Exclusive = (drain) => drain(options.signal),
) {
  const failures = await runPeriodic(owners.periodic, options);
  let tasks = 0;
  let failedLanes: ReadonlySet<string> = new Set();
  try {
    tasks = await exclusive((signal) => drainLanes(owners.lanes, { ...options, signal }));
  } catch (error) {
    if (error instanceof LaneFailures) {
      failedLanes = error.lanes;
      tasks = error.tasks;
    }
    failures.push(error);
  }
  if (failures.length)
    throw new LaneFailures({ lanes: failedLanes, errors: failures, tasks, message: 'Tick failed' });
  return tasks;
}
