import { afterAll, beforeAll, expect, it } from 'vitest';

import { loadWorkerSettings } from '../src/config/analytics.ts';
import type { Executor } from '../src/queue/executor.ts';
import { AnalyticsWorker } from '../src/workers/analytics-worker.ts';
import { enqueue, seedProject } from './referral-fixtures.ts';
import { Fixtures, testDatabase } from './support.ts';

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

async function runPair(kind: string, executor: (ids: string[]) => Executor) {
  const ids = [
    await enqueue(db, { workspaceId, projectId, kind, payload: {} }),
    await enqueue(db, { workspaceId, projectId, kind, payload: {} }),
  ];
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
