import { setTimeout as sleep } from 'node:timers/promises';

import { loadConfig } from '../config.ts';
import { runnerStop } from '../config/execution.ts';
import { createDatabase } from '../db/database.ts';
import { getLogger } from '../logging.ts';
import { exclusiveDrain, LaneFailures, phasesSettled, tickAndDrain } from './runner.ts';
import { runnerOwners, type RunnerOwners } from './runner-owners.ts';

const logger = () => getLogger('workers.runner');

/** One runner execution: run due periodic owners, then drain queued work within the budget. */
export async function runExecution() {
  const config = loadConfig();
  const db = createDatabase(config, { execution: true });
  const leaseDb = createDatabase(config, { execution: true, leases: true });
  const stop = new AbortController();
  const budgetMs = config.execution.budgetSeconds * 1000;
  const lanesStop = AbortSignal.any([
    stop.signal,
    AbortSignal.timeout(budgetMs + runnerStop.laneGraceMs),
  ]);
  const held: { owners: RunnerOwners | null } = { owners: null };
  const forceStop = async (reason: string) => {
    const released = held.owners
      ? await Promise.race([
          held.owners.release().catch(() => 0),
          sleep(runnerStop.releaseCapMs).then(() => 0),
        ])
      : 0;
    logger().warning('runner_forced_stop', { reason, released });
    process.exit(0);
  };
  const hardStop = setTimeout(() => void forceStop('deadline'), budgetMs + runnerStop.hardStopMs);
  hardStop.unref();
  const shutdown = () => {
    stop.abort();
    setTimeout(() => void forceStop('signal'), runnerStop.shutdownGraceMs).unref();
  };
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, shutdown);
  const deadline = performance.now() + budgetMs;
  try {
    const options = { signal: stop.signal, deadline };
    const exclusive = exclusiveDrain(config, options);
    const begin = async () => {
      const built = await runnerOwners(db, config, { signal: lanesStop, leaseDb });
      held.owners = built;
      return built;
    };
    let tasks = 0;
    let failure: unknown = null;
    try {
      tasks = await tickAndDrain(await begin(), options, exclusive);
    } catch (error) {
      failure = error;
      if (error instanceof LaneFailures) tasks = error.tasks;
    }
    const ran = held.owners;
    const failed = failure instanceof LaneFailures ? failure.lanes : new Set<string>();
    const released = ran ? await ran.release() : 0;
    logger().info('runner_completed', {
      tasks,
      drained: ran !== null,
      released,
      failed_lanes: [...failed],
      failed: failure !== null,
      stopped: stop.signal.aborted,
      budget_exhausted: performance.now() >= deadline,
    });
    if (failure !== null) throw failure;
  } finally {
    for (const signal of ['SIGTERM', 'SIGINT'] as const) process.removeListener(signal, shutdown);
    await phasesSettled();
    await Promise.all([db.destroy(), leaseDb.destroy()]);
    clearTimeout(hardStop);
  }
}
