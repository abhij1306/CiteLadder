import { afterAll, describe, expect, it } from 'vitest';

import { deriveExecution } from '../src/audits/derivation.ts';
import { finalizeAudit } from '../src/audits/finalization.ts';
import { AuditWorker } from '../src/audits/worker.ts';
import type { Database } from '../src/db/database.ts';
import { record } from '../src/db/json.ts';
import { searchPolicy } from '../src/search-surfaces/dataforseo.ts';
import { auditTestKey } from './audit-fixtures.ts';
import { auditWorkerHarness } from './audit-worker-fixtures.ts';
import { testConfig, testDatabase } from './support.ts';

const { db, runtime, seed, submittedOverview, ready, stored } = auditWorkerHarness();
const impatient = testDatabase(testConfig({ DB_LOCK_TIMEOUT_MS: '100' }));
afterAll(() => impatient.destroy());
function auditWorker(
  { workspaceId, auditId }: { workspaceId: string; auditId: string },
  send: typeof fetch,
  { database = impatient, now = () => new Date() }: { database?: Database; now?: () => Date } = {},
) {
  return new AuditWorker(
    database,
    runtime,
    auditTestKey,
    {
      execution: deriveExecution,
      finalize: (workspace, audit) => finalizeAudit(database, workspace, audit, async () => {}),
    },
    { taskScope: { workspaceId, auditId }, send, env: {}, now },
  );
}
const dueAt = (auditId: string, at: Date) =>
  db.updateTable('audit_tasks').set({ available_at: at }).where('audit_id', '=', auditId).execute();
function whileConnectionLocked(
  { task }: { task: { provider_route_snapshot: unknown } },
  work: () => Promise<unknown>,
) {
  const connectionId = record(task.provider_route_snapshot).connection_id as string;
  return db.transaction().execute(async (trx) => {
    await trx
      .selectFrom('provider_connections')
      .select('id')
      .where('id', '=', connectionId)
      .forNoKeyUpdate()
      .executeTakeFirstOrThrow();
    await work();
  });
}

const whilePreparationFails = (failing: () => boolean) =>
  db.withPlugin({
    transformQuery: ({ node }) => {
      const prepares =
        node.kind === 'SelectQueryNode' &&
        JSON.stringify(node.from).includes('"provider_connections"');
      if (prepares && failing()) throw Object.assign(new Error('lock timeout'), { code: '55P03' });
      return node;
    },
    transformResult: ({ result }) => Promise.resolve(result),
  });

describe('an audit task whose preparation meets database trouble', () => {
  it('puts a task back when the database fails while it is prepared, and ends it at the run deadline', async () => {
    const t = await seed();
    let at = new Date();
    let calls = 0;
    const blocked = auditWorker(
      t,
      async () => {
        calls++;
        return Response.json({
          status: 'completed',
          output: [{ type: 'message', content: [{ type: 'output_text', text: 'Acme Running.' }] }],
        });
      },
      { now: () => at },
    );
    await whileConnectionLocked(t, () => blocked.runOnce());
    const parked = await stored(t.task.id);
    expect(parked).toMatchObject({ status: 'retry_wait', attempt_count: 0, lease_owner: null });
    expect(parked.available_at.getTime()).toBeGreaterThan(at.getTime());
    await ready(t.task.id);
    await blocked.runOnce();
    expect(await stored(t.task.id)).toMatchObject({ status: 'succeeded', attempt_count: 1 });
    expect(calls).toBe(1);

    const late = await seed();
    at = new Date();
    const ending = auditWorker(late, () => Promise.reject(new Error('unreachable')), {
      now: () => at,
    });
    await whileConnectionLocked(late, () => ending.runOnce());
    expect((await stored(late.task.id)).status).toBe('retry_wait');
    at = new Date(at.getTime() + runtime.audits.max_run_seconds * 1000);
    await ready(late.task.id);
    await whileConnectionLocked(late, () => ending.runOnce());
    expect(await stored(late.task.id)).toMatchObject({
      status: 'failed',
      error_code: 'run_deadline_exceeded',
      attempt_count: 0,
    });
  });
  it('tries one task of a run at a time with growing waits, and ends the run only at its deadline', async () => {
    const t = await seed(false, ['Which trail shoe lasts longest?']);
    const start = new Date();
    let at = start;
    const blocked = auditWorker(t, () => Promise.reject(new Error('unreachable')), {
      database: whilePreparationFails(() => true),
      now: () => at,
    });
    const run = () =>
      db
        .selectFrom('audit_tasks')
        .select(['id', 'status', 'available_at', 'error_code'])
        .where('audit_id', '=', t.auditId)
        .orderBy('available_at')
        .execute();
    await dueAt(t.auditId, start);
    const waits: number[] = [];
    const dueTogether: number[] = [];
    const total = (await run()).length;
    for (let turn = 0; turn < 80; turn++) {
      const waiting = (await run()).filter((task) => task.status !== 'failed');
      const next = waiting[0];
      if (!next) break;
      dueTogether.push(
        waiting.filter((task) => task.available_at.getTime() === next.available_at.getTime())
          .length,
      );
      if (next.available_at > at) {
        waits.push(next.available_at.getTime() - at.getTime());
        at = next.available_at;
      }
      await blocked.runOnce();
    }
    expect((await run()).map((task) => [task.status, task.error_code])).toEqual(
      Array.from({ length: total }, () => ['failed', 'run_deadline_exceeded']),
    );
    expect(dueTogether.length).toBeLessThan(total * 3 + 20);
    expect(dueTogether.slice(total, total + 5)).toEqual([total, 1, 1, 1, 1]);
    expect(Math.max(...waits)).toBeGreaterThan(4 * (waits[0] ?? Infinity));
    expect(at.getTime() - start.getTime()).toBe(runtime.audits.max_run_seconds * 1000);
  });

  it('finishes a run once a disturbance of 25 minutes is over', async () => {
    const t = await seed(false, ['Which trail shoe lasts longest?']);
    const start = new Date();
    let at = start;
    const disturbed = () => at.getTime() - start.getTime() < 25 * 60_000;
    const worker = auditWorker(
      t,
      async () =>
        Response.json({
          status: 'completed',
          output: [{ type: 'message', content: [{ type: 'output_text', text: 'Acme Running.' }] }],
        }),
      { database: whilePreparationFails(disturbed), now: () => at },
    );
    const waiting = () =>
      db
        .selectFrom('audit_tasks')
        .select('available_at')
        .where('audit_id', '=', t.auditId)
        .where('status', 'in', ['queued', 'retry_wait'])
        .orderBy('available_at')
        .executeTakeFirst();
    await dueAt(t.auditId, start);
    for (let next = await waiting(); next; next = await waiting()) {
      if (next.available_at > at) at = next.available_at;
      await worker.runOnce();
    }
    const outcomes = await db
      .selectFrom('audit_tasks')
      .select(['status', 'attempt_count'])
      .where('audit_id', '=', t.auditId)
      .execute();
    expect(outcomes).toEqual(outcomes.map(() => ({ status: 'succeeded', attempt_count: 1 })));
    expect(outcomes.length).toBeGreaterThan(1);
  });

  it('goes on with a run whose other answers arrive while one task keeps failing', async () => {
    const t = await seed(false, ['Which trail shoe lasts longest?']);
    const send = async () =>
      Response.json({
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'Acme Running.' }] }],
      });
    let at = new Date();
    const worker = auditWorker(t, send, { now: () => at });
    for (let round = 0; round < 2; round++) {
      await ready(t.task.id);
      await whileConnectionLocked(t, () => worker.runOnce());
      at = new Date(at.getTime() + 60_000);
    }
    const other = await db
      .selectFrom('audit_tasks')
      .select('id')
      .where('audit_id', '=', t.auditId)
      .where('id', '!=', t.task.id)
      .executeTakeFirstOrThrow();
    await ready(other.id);
    await worker.runOnce();
    expect(await stored(other.id)).toMatchObject({ status: 'succeeded' });
    await ready(t.task.id);
    await worker.runOnce();
    expect(await stored(t.task.id)).toMatchObject({ status: 'succeeded', attempt_count: 1 });
  });

  it.each([
    [0, 'awaiting_provider_result', 1],
    [searchPolicy.constants.poll_ceiling, 'failed', searchPolicy.constants.poll_ceiling],
  ])(
    'keeps a paid submission at poll %s through a database failure as %s',
    async (polls, status, next) => {
      const t = await submittedOverview(polls);
      let calls = 0;
      const blocked = auditWorker(t, async () => {
        calls++;
        return Response.json({});
      });
      await whileConnectionLocked(t, () => blocked.runOnce());
      expect(await stored(t.task.id)).toMatchObject({
        status,
        provider_task_id: 'aio-task',
        provider_poll_count: next,
        attempt_count: 1,
      });
      expect(calls).toBe(0);
    },
  );

  it.each([
    ['gemini_cloro', 'cloro-task', { success: true, task: { id: 'cloro-task', status: 'QUEUED' } }],
    [
      'google_ai_overview',
      'aio-task',
      {
        status_code: 20000,
        tasks: [
          { id: 'aio-task', status_code: 20100, status_message: 'Task Created.', cost: 0.002 },
        ],
      },
    ],
  ] as const)(
    'puts a %s task back when the database fails before its submission is recorded, then sends it once',
    async (engine, taskId, reply) => {
      const t = await seed(true, [], engine);
      let failures = 1;
      const failing = db.withPlugin({
        transformQuery: ({ node }) => {
          const records =
            node.kind === 'UpdateQueryNode' &&
            JSON.stringify(node).includes('provider_task_submitted_at');
          if (records && failures-- > 0)
            throw Object.assign(new Error('statement timeout'), { code: '57014' });
          return node;
        },
        transformResult: ({ result }) => Promise.resolve(result),
      });
      let calls = 0;
      const send = async () => {
        calls++;
        return Response.json(reply);
      };
      await auditWorker(t, send, { database: failing }).runOnce();
      expect(await stored(t.task.id)).toMatchObject({
        status: 'retry_wait',
        attempt_count: 0,
        provider_submission_ref: '',
      });
      expect(calls).toBe(0);
      await ready(t.task.id);
      await auditWorker(t, send, { database: failing }).runOnce();
      expect((await stored(t.task.id)).provider_task_id).toBe(taskId);
      expect(calls).toBe(1);
    },
  );
});
