import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';
import { testDatabase } from './support.ts';
import { AgentFixtures, emptyPackage } from './agent-support.ts';
import { readChat, listChats } from '../src/agent/reads.ts';
import { subjectTryXactLock, subjectXactLock } from '../src/db/advisory-lock.ts';
import { mapped } from '../src/routes/agent-errors.ts';

describe('Agent enqueue lock on PostgreSQL', () => {
  const db = testDatabase();
  const fixtures = new AgentFixtures(db);
  afterAll(async () => {
    await fixtures.cleanup();
    await db.destroy();
  });

  it('reads a slow context outside the enqueue lock; concurrent sends give one turn and a typed refusal', async () => {
    const scope = await fixtures.scope();
    const lockFree: boolean[] = [];
    let probing = Promise.resolve(true);
    const gated = () => {
      let arrived = 0;
      let open = () => {};
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      return fixtures.store({
        context: async () => {
          probing = probing.then(() =>
            db
              .transaction()
              .execute((probe) => subjectTryXactLock(probe, `agent-enqueue:${scope.workspaceId}`)),
          );
          lockFree.push(await probing);
          if (++arrived === 2) open();
          await gate;
          return emptyPackage;
        },
      });
    };
    const request = { key: randomUUID(), message: 'Start' };
    const pair = gated();
    const [first, replay] = await Promise.all([
      pair.enqueue(scope, request),
      pair.enqueue(scope, request),
    ]);
    expect(replay.id).toBe(first.id);
    await fixtures.store().cancel(scope, first.chat_id, first.id);
    const followUps = gated();
    const outcomes = await Promise.allSettled(
      ['One', 'Two'].map((message) =>
        followUps.enqueue(scope, { chatId: first.chat_id, key: randomUUID(), message }),
      ),
    );
    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(outcomes.find((outcome) => outcome.status === 'rejected')).toMatchObject({
      reason: { code: 'agent_run_active' },
    });
    expect(lockFree).toEqual([true, true, true, true]);
    const detail = await readChat(db, scope, first.chat_id);
    expect(detail.messages.filter((message) => message.role === 'user')).toHaveLength(2);
  });
  it('maps a lock timeout on the enqueue lock to a retryable agent_run_active conflict', async () => {
    const scope = await fixtures.scope();
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = () => {};
    const holding = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const holder = db.transaction().execute(async (trx) => {
      await subjectXactLock(trx, `agent-enqueue:${scope.workspaceId}`);
      locked();
      await held;
    });
    await holding;
    const refused = db.transaction().execute(async (trx) => {
      await sql`set local lock_timeout = '50ms'`.execute(trx);
      return mapped(() =>
        fixtures.store().enqueueWith(trx, scope, { key: randomUUID(), message: 'Blocked' }),
      );
    });
    try {
      await expect(refused).rejects.toMatchObject({
        status: 409,
        code: 'agent_run_active',
        retryable: true,
      });
    } finally {
      release();
      await holder;
    }
    expect(await listChats(db, scope)).toMatchObject({ items: [] });
  });
});
