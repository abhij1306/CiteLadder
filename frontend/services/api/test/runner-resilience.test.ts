import { setImmediate as turn } from 'node:timers/promises';
import { describe, expect, it, vi } from 'vitest';
import { createDatabase } from '../src/db/database.ts';
import { setLogSink } from '../src/logging.ts';
import { drainLanes, LaneFailures, laneRetryDelay, runPeriodic } from '../src/workers/runner.ts';
import { SiteHealthWorker } from '../src/workers/site-health-worker.ts';
import { SiteFixtures } from './site-health-fixtures.ts';
import { testConfig } from './support.ts';

const options = () => ({
  signal: new AbortController().signal,
  deadline: 100,
  now: () => 0,
  firstLane: 0,
});

describe('runner resilience', () => {
  it('runs a crash suspect lane alone before any other lane starts', async () => {
    const order: string[] = [];
    let suspects = 2;
    let soloRunning = false;
    let others = 0;
    const lane = (name: string, solo?: true) => ({
      name,
      ...(solo ? { solo } : {}),
      run: async () => {
        if (solo) {
          order.push(others ? `${name} overlapped` : name);
          soloRunning = true;
          await turn();
          soloRunning = false;
          return suspects ? (suspects--, 1) : 0;
        }
        others++;
        order.push(soloRunning ? `${name} overlapped` : name);
        await turn();
        others--;
        return 0;
      },
    });
    const tasks = await drainLanes([lane('audits'), lane('suspects', true), lane('analytics')], {
      ...options(),
      deadline: Number.POSITIVE_INFINITY,
    });
    expect(tasks).toBe(2);
    expect(order).toEqual(['suspects', 'suspects', 'suspects', 'audits', 'analytics']);
  });

  it('idles a lane after a transient database error and retries it after the backoff', async () => {
    let clock = 0;
    const lockTimeout = Object.assign(new Error('canceling statement due to lock timeout'), {
      code: '55P03',
    });
    const calls: string[] = [];
    let left = 1;
    const tasks = await drainLanes(
      [
        {
          name: 'audits',
          run: async () => {
            if (!calls.length) {
              calls.push('failed');
              throw lockTimeout;
            }
            calls.push('retried');
            return left ? (left--, 1) : 0;
          },
        },
      ],
      {
        ...options(),
        deadline: Number.POSITIVE_INFINITY,
        now: () => clock,
        pause: async (ms) => {
          clock += ms;
        },
      },
    );
    expect(tasks).toBe(1);
    expect(calls).toEqual(['failed', 'retried', 'retried']);
    expect(clock).toBeGreaterThanOrEqual(laneRetryDelay(1) / 2);
    expect(clock).toBeLessThanOrEqual(laneRetryDelay(1));
  });

  it('fails a lane on a non-transient error, or on its third transient error in a row', async () => {
    let clock = 0;
    const restore = setLogSink(() => {});
    const poolTimeout = new Error('timeout exceeded when trying to connect');
    const transient = vi.fn(async () => {
      throw poolTimeout;
    });
    const broken = vi.fn(async () => {
      throw new TypeError('bad state');
    });
    try {
      const error = await drainLanes(
        [
          { name: 'transient', run: transient },
          { name: 'broken', run: broken },
        ],
        {
          ...options(),
          deadline: Number.POSITIVE_INFINITY,
          now: () => clock,
          pause: async (ms) => {
            clock += ms;
          },
        },
      ).catch((caught: unknown) => caught);
      if (!(error instanceof LaneFailures)) throw new Error('expected lane failures');
      expect([...error.lanes].sort()).toEqual(['broken', 'transient']);
      expect(transient).toHaveBeenCalledTimes(3);
      expect(broken).toHaveBeenCalledTimes(1);
    } finally {
      setLogSink(restore);
    }
  });

  it('answers at the tick budget while a slow phase runs on, reports it, and skips it until it ends', async () => {
    const slow = Promise.withResolvers<void>();
    const later = vi.fn(async () => undefined);
    const phases = [
      { name: 'slow', run: () => slow.promise },
      { name: 'later', run: later },
    ];
    const tick = () =>
      runPeriodic(phases, {
        signal: new AbortController().signal,
        deadline: 1,
        now: () => 0,
      });
    expect(await tick()).toEqual({ failures: [], unfinished: ['slow'] });
    expect(later).toHaveBeenCalledTimes(1);
    expect(await tick()).toEqual({ failures: [], unfinished: ['slow'] });
    expect(later).toHaveBeenCalledTimes(2);
    slow.resolve();
    await slow.promise;
    await turn();
    expect(await tick()).toEqual({ failures: [], unfinished: [] });
    expect(later).toHaveBeenCalledTimes(3);
  });

  it('logs one error when a phase stays unfinished tick after tick', async () => {
    const lines: { event?: string; severity?: string; phase?: string; phases?: string[] }[] = [];
    const restore = setLogSink((line) => lines.push(JSON.parse(line)));
    const stuck = Promise.withResolvers<void>();
    const phases = [
      { name: 'stuck', run: () => stuck.promise },
      { name: 'fine', run: async () => undefined },
    ];
    try {
      for (let tick = 0; tick < 8; tick++)
        await runPeriodic(phases, {
          signal: new AbortController().signal,
          deadline: 1,
          now: () => 0,
        });
    } finally {
      stuck.resolve();
      setLogSink(restore);
    }
    const warned = lines.filter((line) => line.severity === 'WARNING');
    expect(warned.map((line) => line.phases)).toEqual(Array.from({ length: 8 }, () => ['stuck']));
    const errors = lines.filter((line) => line.severity === 'ERROR');
    expect(errors.map((line) => [line.event, line.phase])).toEqual([['tick_phase_stuck', 'stuck']]);
  });

  it('repeats an interrupted phase once after the others, and leaves an overloaded or broken one', async () => {
    const restore = setLogSink(() => {});
    const order: string[] = [];
    const failing = (name: string, error: Error, times: number) => ({
      name,
      run: async () => {
        order.push(name);
        if (times-- > 0) throw error;
      },
    });
    const restarting = Object.assign(new Error('starting up'), { code: '57P03' });
    const timeout = Object.assign(new Error('statement timeout'), { code: '57014' });
    try {
      const { failures } = await runPeriodic(
        [
          failing('healed', restarting, 1),
          failing('still-down', restarting, 9),
          failing('slow', timeout, 1),
          failing('broken', new TypeError('bad state'), 1),
          failing('last', restarting, 0),
        ],
        { ...options(), pause: async () => undefined },
      );
      expect(failures.map((failure) => failure.phase)).toEqual(['still-down', 'slow', 'broken']);
    } finally {
      setLogSink(restore);
    }
    expect(order).toEqual([
      'healed',
      'still-down',
      'slow',
      'broken',
      'last',
      'healed',
      'still-down',
    ]);
  });

  it('returns a Site Health task stopped with its runner to the queue without charging an attempt', async () => {
    const db = createDatabase(testConfig({}), { execution: true });
    const fixtures = new SiteFixtures(db);
    try {
      const seed = await fixtures.crawl('running');
      const id = await fixtures.task(seed, 'analyze');
      const stop = new AbortController();
      const worker = new SiteHealthWorker(db, {
        taskScope: { workspaceId: seed.workspaceId, crawlId: seed.crawlId },
        signal: stop.signal,
        executors: {
          analyze: async () => {
            stop.abort();
          },
        },
      });
      expect(await worker.runOnce(1)).toBe(1);
      expect(
        await db
          .selectFrom('site_crawl_tasks')
          .select(['status', 'attempt_count', 'lease_owner', 'error_code'])
          .where('id', '=', id)
          .executeTakeFirstOrThrow(),
      ).toEqual({
        status: 'retry_wait',
        attempt_count: 0,
        lease_owner: null,
        error_code: 'runner_stopped',
      });
    } finally {
      await fixtures.cleanup();
      await db.destroy();
    }
  });
});
