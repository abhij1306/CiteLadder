import { setLogSink } from '../src/logging.ts';
import { setImmediate as settle } from 'node:timers/promises';

import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import { loadWorkerSettings } from '../src/config/analytics.ts';
import type { Executor } from '../src/queue/executor.ts';
import { TaskQueue } from '../src/queue/task-queue.ts';
import { AnalyticsWorker } from '../src/workers/analytics-worker.ts';
import { enqueue, seedProject } from './referral-fixtures.ts';
import { databaseFault, Fixtures, testDatabase } from './support.ts';

const db = testDatabase();
const fixtures = new Fixtures(db);
let workspaceId: string;
let projectId: string;

beforeAll(async () => {
  workspaceId = await fixtures.joinedWorkspace(await fixtures.user());
  projectId = await seedProject(db, workspaceId);
});

afterAll(async () => {
  await db.deleteFrom('analytics_tasks').where('workspace_id', '=', workspaceId).execute();
  await fixtures.cleanup();
  await db.destroy();
});

async function enqueueOldestFirst(tasks: readonly { projectId: string; kind: string }[]) {
  const ids: string[] = [];
  const dueFrom = Date.now() - 60_000;
  for (const [index, task] of tasks.entries()) {
    const id = await enqueue(db, { workspaceId, ...task, payload: {} }); // NOSONAR
    await db // NOSONAR
      .updateTable('analytics_tasks')
      .set({ available_at: new Date(dueFrom + index * 1000) })
      .where('id', '=', id)
      .execute();
    ids.push(id);
  }
  return ids;
}

async function runPair(kind: string, executor: (ids: string[]) => Executor) {
  const ids = await enqueueOldestFirst([
    { projectId, kind },
    { projectId, kind },
  ]);
  const batch = new AnalyticsWorker(db, loadWorkerSettings({}), {
    owner: 'batch-test',
    executors: { [kind]: executor(ids) },
    taskScope: { workspaceId, taskIds: ids },
    concurrency: 2,
  });
  const ran = await batch.runOnce();
  const statuses = await db
    .selectFrom('analytics_tasks')
    .select('status')
    .where('id', 'in', ids)
    .execute();
  return { ran, statuses: statuses.map((row) => row.status) };
}

it('runs per-answer tasks of one project side by side', async () => {
  const { promise: bothStarted, resolve } = Promise.withResolvers<void>();
  let started = 0;
  const waitForPeer =
    (ids: string[]): Executor =>
    async () => {
      started += 1;
      if (started === ids.length) resolve();
      await bothStarted;
    };
  expect(await runPair('answer_perception', waitForPeer)).toEqual({
    ran: 2,
    statuses: ['succeeded', 'succeeded'],
  });
});

it('runs other tasks of one project one after another, oldest first', async () => {
  const events: string[] = [];
  const record =
    (ids: string[]): Executor =>
    async (task) => {
      events.push(`start ${ids.indexOf(task.id)}`);
      await db.selectFrom('analytics_tasks').select('id').where('id', 'in', ids).execute();
      events.push(`end ${ids.indexOf(task.id)}`);
    };
  expect(await runPair('ingest_referrals', record)).toEqual({
    ran: 2,
    statuses: ['succeeded', 'succeeded'],
  });
  expect(events).toEqual(['start 0', 'end 0', 'start 1', 'end 1']);
});

const kindsHeld = async (tasks: readonly { projectId: string; kind: string }[]) => {
  const ids = await enqueueOldestFirst(tasks);
  const held = new Map(ids.map((id) => [id, Promise.withResolvers<void>()]));
  const started = new Map(ids.map((id) => [id, Promise.withResolvers<void>()]));
  const executor: Executor = async (task) => {
    started.get(task.id)!.resolve();
    await held.get(task.id)!.promise;
  };
  const worker = new AnalyticsWorker(
    db,
    { ...loadWorkerSettings({}), pollIntervalSeconds: 0.05 },
    {
      owner: 'drain-test',
      executors: Object.fromEntries(tasks.map(({ kind }) => [kind, executor])),
      taskScope: { workspaceId, taskIds: ids },
      concurrency: 3,
    },
  );
  const status = async (index: number) =>
    await db
      .selectFrom('analytics_tasks')
      .select(['status', 'attempt_count', 'lease_owner'])
      .where('id', '=', ids[index]!)
      .executeTakeFirstOrThrow();
  return {
    worker,
    status,
    started: (index: number) => started.get(ids[index]!)!.promise,
    finish: (index: number) => held.get(ids[index]!)!.resolve(),
  };
};

it('gives a workspace one place for long runs and keeps a place for short tasks', async () => {
  const projects = [projectId];
  while (projects.length < 6) projects.push(await seedProject(db, workspaceId)); // NOSONAR
  const run = await kindsHeld([
    { projectId: projects[0]!, kind: 'search_intelligence_acquisition' },
    { projectId: projects[1]!, kind: 'search_intelligence_acquisition' },
    { projectId: projects[2]!, kind: 'crawl_log_pull' },
    { projectId: projects[3]!, kind: 'crawl_log_pull' },
    { projectId: projects[4]!, kind: 'ingest_referrals' },
    { projectId: projects[5]!, kind: 'ingest_referrals' },
  ]);
  const drained = run.worker.drain(() => true);
  await Promise.all([run.started(0), run.started(2), run.started(4)]);
  run.finish(4);
  await run.started(5);
  expect((await run.status(3)).status).toBe('queued');
  run.finish(2);
  await run.started(3);
  run.finish(3);
  run.finish(5);
  await vi.waitFor(async () => expect((await run.status(3)).status).toBe('succeeded'));
  expect((await run.status(1)).status).toBe('queued');
  run.finish(0);
  await run.started(1);
  run.finish(1);
  expect(await drained).toBe(6);
});

it('leaves a task queued while another of its project runs', async () => {
  const run = await kindsHeld([
    { projectId, kind: 'ingest_referrals' },
    { projectId, kind: 'ingest_referrals' },
  ]);
  const drained = run.worker.drain(() => true);
  await run.started(0);
  expect(await run.status(1)).toEqual({ status: 'queued', attempt_count: 0, lease_owner: null });
  run.finish(0);
  await run.started(1);
  run.finish(1);
  expect(await drained).toBe(2);
});

it('claims nothing more once it may not', async () => {
  const run = await kindsHeld([
    { projectId, kind: 'ingest_referrals' },
    { projectId, kind: 'ingest_referrals' },
  ]);
  let open = true;
  const drained = run.worker.drain(() => open);
  await run.started(0);
  open = false;
  run.finish(0);
  expect(await drained).toBe(1);
  expect((await run.status(1)).status).toBe('queued');
});

it('claims the next task of a project whose running one ends during a claim', async () => {
  const run = await kindsHeld([
    { projectId, kind: 'ingest_referrals' },
    { projectId, kind: 'ingest_referrals' },
  ]);
  const { claim } = TaskQueue.prototype;
  let calls = 0;
  const racing = vi.spyOn(TaskQueue.prototype, 'claim').mockImplementation(async function (
    this: TaskQueue,
    options,
  ) {
    const rows = await claim.call(this, options);
    calls += 1;
    if (calls === 2) {
      run.finish(0);
      await vi.waitFor(async () => expect((await run.status(0)).status).toBe('succeeded'));
      await settle();
    }
    return rows;
  });
  try {
    run.finish(1);
    expect(await run.worker.drain(() => true)).toBe(2);
  } finally {
    racing.mockRestore();
  }
});

it('claims again after a lost connection while a task still runs', async () => {
  const other = await seedProject(db, workspaceId);
  const run = await kindsHeld([
    { projectId, kind: 'ingest_referrals' },
    { projectId: other, kind: 'ingest_referrals' },
  ]);
  const { claim } = TaskQueue.prototype;
  let calls = 0;
  const failing = vi.spyOn(TaskQueue.prototype, 'claim').mockImplementation(async function (
    this: TaskQueue,
    options,
  ) {
    calls += 1;
    if (calls === 2) throw Object.assign(new Error('terminating connection'), { code: '57P01' });
    return claim.call(this, options);
  });
  try {
    const drained = run.worker.drain(() => true);
    await Promise.all([run.started(0), run.started(1)]);
    run.finish(0);
    run.finish(1);
    expect(await drained).toBe(2);
  } finally {
    failing.mockRestore();
  }
});

it('never counts a database fault of ours, yet gives up on a task that is hours old', async () => {
  const [id] = await enqueueOldestFirst([{ projectId, kind: 'ingest_referrals' }]);
  const worker = new AnalyticsWorker(db, loadWorkerSettings({}), {
    owner: 'fault-test',
    executors: { ingest_referrals: () => Promise.reject(databaseFault('57P01')) },
    taskScope: { workspaceId, taskIds: [id!] },
  });
  const failOnce = async (created: Date) => {
    await db
      .updateTable('analytics_tasks')
      .set({ available_at: new Date(0), created_at: created })
      .where('id', '=', id!)
      .execute();
    await worker.runOnce();
    return db
      .selectFrom('analytics_tasks')
      .select(['status', 'attempt_count', 'available_at', 'updated_at'])
      .where('id', '=', id!)
      .executeTakeFirstOrThrow();
  };
  const errors: string[] = [];
  const restore = setLogSink((line) => {
    if ((JSON.parse(line) as { level: string }).level === 'error') errors.push(line);
  });
  for (let round = 0; round < 4; round += 1) {
    const task = await failOnce(new Date()); // NOSONAR
    expect(task).toMatchObject({ status: 'retry_wait', attempt_count: 0 });
    expect(task.available_at.getTime() - task.updated_at.getTime()).toBeGreaterThanOrEqual(30_000);
  }
  setLogSink(restore);
  expect(errors).toEqual([expect.stringContaining('lane_task_failed')]);
  const old = new Date(Date.now() - 7 * 3_600_000);
  await failOnce(old);
  await failOnce(old);
  expect(await failOnce(old)).toMatchObject({ status: 'failed', attempt_count: 3 });
});
