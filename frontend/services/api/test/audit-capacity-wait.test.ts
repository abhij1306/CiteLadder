import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { auditTestKey } from './audit-fixtures.ts';
import { auditWorkerHarness } from './audit-worker-fixtures.ts';
import { testConfig, testDatabase } from './support.ts';
import { AuditWorker } from '../src/audits/worker.ts';
import { deriveExecution } from '../src/audits/derivation.ts';
const { db, runtime, seed, worker, stored } = auditWorkerHarness();
describe('audit capacity waits', () => {
  it('parks a full-pool task for the park window and a freed slot wakes the earliest waiter', async () => {
    const t = await seed();
    const at = new Date();
    const park = runtime.audits.capacity_wait_park_seconds * 1000;
    const answer = async () =>
      Response.json({
        status: 'completed',
        output: [{ type: 'message', content: [{ type: 'output_text', text: 'Acme Running.' }] }],
      });
    const pool = (perTransport: number, concurrency: number) => ({
      ...runtime,
      audits: {
        ...runtime.audits,
        worker_concurrency: concurrency,
        per_transport_concurrency: perTransport,
      },
    });
    await db
      .updateTable('audit_tasks')
      .set({ available_at: new Date(0) })
      .where('audit_id', '=', t.auditId)
      .execute();
    expect(await worker(t, answer, pool(0, 3), () => at).runOnce()).toBe(3);
    const parked = await db
      .selectFrom('audit_tasks')
      .select(['id', 'status', 'available_at'])
      .where('audit_id', '=', t.auditId)
      .orderBy('id')
      .execute();
    expect(parked.map((task) => [task.status, task.available_at.getTime() - at.getTime()])).toEqual(
      [
        ['capacity_wait', park],
        ['capacity_wait', park],
        ['capacity_wait', park],
      ],
    );
    const [first, ...waiting] = parked;
    await db
      .updateTable('audit_tasks')
      .set({ available_at: at })
      .where('id', '=', first!.id)
      .execute();
    expect(await worker(t, answer, pool(1, 1), () => at).runOnce()).toBe(1);
    const after = await db
      .selectFrom('audit_tasks')
      .select(['id', 'status', 'available_at'])
      .where(
        'id',
        'in',
        waiting.map((task) => task.id),
      )
      .orderBy('id')
      .execute();
    expect(after.map((task) => [task.status, task.available_at.getTime() - at.getTime()])).toEqual([
      ['capacity_wait', 0],
      ['capacity_wait', park],
    ]);
    expect(await stored(first!.id)).toMatchObject({ status: 'succeeded' });
  });
  it('parks a task again when the pool is still full after its park window', async () => {
    const t = await seed();
    const at = new Date();
    const park = runtime.audits.capacity_wait_park_seconds * 1000;
    const later = new Date(at.getTime() + park);
    const full = {
      ...runtime,
      audits: { ...runtime.audits, worker_concurrency: 3, per_transport_concurrency: 0 },
    };
    const unreachable = async () => Response.error();
    await db
      .updateTable('audit_tasks')
      .set({ available_at: new Date(0) })
      .where('audit_id', '=', t.auditId)
      .execute();
    expect(await worker(t, unreachable, full, () => at).runOnce()).toBe(3);
    expect(await worker(t, unreachable, full, () => later).runOnce()).toBe(3);
    const parked = await db
      .selectFrom('audit_tasks')
      .select(['status', 'available_at'])
      .where('audit_id', '=', t.auditId)
      .execute();
    expect(
      parked.map((task) => [task.status, task.available_at.getTime() - later.getTime()]),
    ).toEqual([
      ['capacity_wait', park],
      ['capacity_wait', park],
      ['capacity_wait', park],
    ]);
  });
  it.each([
    { taskFailures: 'log' as const, rejects: false },
    { taskFailures: 'throw' as const, rejects: true },
  ])(
    'a lock timeout inside a task rejects the drain only when task failures throw ($taskFailures)',
    async ({ taskFailures, rejects }) => {
      const t = await seed();
      const impatient = testDatabase(testConfig({ DB_LOCK_TIMEOUT_MS: '100' }));
      try {
        await db
          .updateTable('audit_tasks')
          .set({ available_at: new Date(Date.now() + 3_600_000) })
          .where('audit_id', '=', t.auditId)
          .where('id', '!=', t.task.id)
          .execute();
        const drained = await db.transaction().execute(async (trx) => {
          await trx
            .selectFrom('audits')
            .select('id')
            .where('id', '=', t.auditId)
            .forUpdate()
            .execute();
          return new AuditWorker(
            impatient,
            runtime,
            auditTestKey,
            { execution: deriveExecution, finalize: async () => {} },
            { owner: 'worker', taskScope: t, env: {}, taskFailures },
          )
            .drain(() => true)
            .then(
              (claimed) => ({ claimed, code: null }),
              (error: unknown) => ({
                claimed: null,
                code: error instanceof pg.DatabaseError ? error.code : null,
              }),
            );
        });
        expect(drained).toEqual(
          rejects ? { claimed: null, code: '55P03' } : { claimed: 1, code: null },
        );
        expect(await stored(t.task.id)).toMatchObject({ status: 'leased', attempt_count: 0 });
      } finally {
        await impatient.destroy();
      }
    },
  );
});
