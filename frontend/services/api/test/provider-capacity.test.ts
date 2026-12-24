import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import {
  acquireCapacity,
  awaitSlot,
  releaseCapacity,
  type CapacityRequest,
} from '../src/providers/capacity.ts';
import { wakeCapacityWaiters } from '../src/queue/audit-queue.ts';
import { connectionPoolIdentity } from '../src/providers/credential-identity.ts';
import { createSecretCipher } from '../src/integrations/fernet.ts';
import { createAudits } from '../src/audits/creation.ts';
import { policy } from '../src/config.ts';
import { auditRuntime } from '../src/audits/config.ts';
import { auditInput } from '../src/audits/inputs.ts';
import { AuditMaintenance } from '../src/audits/maintenance.ts';
import { testDatabase } from './support.ts';
import { VisibilityFixtures } from './visibility-fixtures.ts';
import { auditTenant } from './audit-fixtures.ts';

const db = testDatabase(),
  fixtures = new VisibilityFixtures(db);
const runtime = auditRuntime({});
const identities: string[] = [];
afterEach(async () => {
  if (identities.length)
    await db
      .deleteFrom('provider_capacity_buckets')
      .where('account_pool_identity', 'in', identities)
      .execute();
  identities.length = 0;
  await fixtures.cleanup();
});
afterAll(async () => {
  await db.destroy();
});
async function seed() {
  const t = await auditTenant(db, fixtures);
  const [id] = await createAudits(
    db,
    t.workspaceId,
    auditInput.parse({ project_id: t.projectId, prompt_set_id: t.setId, engines: ['chatgpt'] }),
    {},
    runtime,
  );
  const tasks = await db
    .selectFrom('audit_tasks')
    .select('id')
    .where('audit_id', '=', id)
    .execute();
  const identity = randomUUID();
  identities.push(identity);
  const request: CapacityRequest = {
    taskId: tasks[0]!.id,
    attempt: 1,
    engine: 'chatgpt',
    transport: 'openai',
    connectionId: t.connectionId,
    accountPoolIdentity: identity,
  };
  return { ...t, tasks, request };
}
describe('shared PostgreSQL provider capacity', () => {
  it('serializes competing workers and expired leases restore concurrency after a crash', async () => {
    const t = await seed();
    const limited = { ...runtime, audits: { ...runtime.audits, per_transport_concurrency: 1 } };
    const at = new Date();
    const requests = t.tasks.slice(0, 2).map((task) => ({ ...t.request, taskId: task.id }));
    const decisions = await Promise.all(
      requests.map((request) => acquireCapacity(db, request, limited, at)),
    );
    expect(decisions.filter((decision) => decision.acquired)).toHaveLength(1);
    expect(decisions.find((decision) => !decision.acquired)).toMatchObject({
      code: 'capacity_concurrency',
    });
    const blockedIndex = decisions.findIndex((decision) => !decision.acquired);
    const future = new Date(at.getTime() + limited.audits.capacity_lease_ttl_seconds * 1000 + 1);
    expect((await acquireCapacity(db, requests[blockedIndex]!, limited, future)).acquired).toBe(
      true,
    );
  });
  it('a release wakes one waiter parked on the freed pool, and a slot freed before the park is seen', async () => {
    const t = await seed();
    const limited = { ...runtime, audits: { ...runtime.audits, per_transport_concurrency: 1 } };
    const [holder, first, second] = t.tasks.map((task) => ({ ...t.request, taskId: task.id }));
    const at = new Date();
    const until = new Date(at.getTime() + 30_000);
    expect((await acquireCapacity(db, holder!, limited, at)).acquired).toBe(true);
    for (const [order, waiter] of [first!, second!].entries()) {
      const decision = await acquireCapacity(db, waiter, limited, at); // NOSONAR
      if (decision.acquired) throw new Error('the pool should be full');
      await db // NOSONAR
        .updateTable('audit_tasks')
        .set({ status: 'capacity_wait', available_at: until })
        .where('id', '=', waiter.taskId!)
        .execute();
      expect(
        await awaitSlot(
          db,
          { bucketId: decision.bucketId, taskId: waiter.taskId!, attempt: 1, until },
          new Date(at.getTime() + order),
        ),
      ).toBe(true);
    }
    const woken = await releaseCapacity(db, holder!, limited, {}, at);
    expect(woken).toEqual([first!.taskId]);
    await wakeCapacityWaiters(db, woken, at);
    const parked = await db
      .selectFrom('audit_tasks')
      .select(['id', 'available_at'])
      .where('id', 'in', [first!.taskId!, second!.taskId!])
      .execute();
    expect(
      Object.fromEntries(parked.map((task) => [task.id, task.available_at.getTime()])),
    ).toEqual({ [first!.taskId!]: at.getTime(), [second!.taskId!]: until.getTime() });
    expect((await acquireCapacity(db, first!, limited, at)).acquired).toBe(true);
    const late = await acquireCapacity(db, second!, limited, at);
    if (late.acquired) throw new Error('the woken waiter holds the only slot');
    await releaseCapacity(db, first!, limited, {}, at);
    expect(
      await awaitSlot(
        db,
        { bucketId: late.bucketId, taskId: second!.taskId!, attempt: 1, until },
        at,
      ),
    ).toBe(false);
  });
  it('purges long-expired leases in maintenance while live leases keep holding capacity', async () => {
    const t = await seed();
    const limited = { ...runtime, audits: { ...runtime.audits, per_transport_concurrency: 1 } };
    const [first, second, third] = t.tasks.map((task) => ({ ...t.request, taskId: task.id }));
    const old = new Date('2001-01-01T00:00:00Z');
    expect((await acquireCapacity(db, first!, limited, old)).acquired).toBe(true);
    await releaseCapacity(db, first!, limited, {}, old);
    const now = new Date();
    const live = await acquireCapacity(db, second!, limited, now);
    expect(live.acquired).toBe(true);
    await new AuditMaintenance(db, async () => {}).purgeCapacityLeases(now);
    const remaining = await db
      .selectFrom('provider_capacity_leases')
      .select(['task_id', 'released_at'])
      .where('task_id', 'in', [first!.taskId!, second!.taskId!])
      .execute();
    expect(remaining).toEqual([
      { task_id: second!.taskId, released_at: null },
      { task_id: second!.taskId, released_at: null },
    ]);
    expect(await acquireCapacity(db, third!, limited, now)).toMatchObject({
      acquired: false,
      code: 'capacity_concurrency',
    });
  });
  it('consumes paced starts permanently and shares bounded cooldowns with sibling tasks', async () => {
    const t = await seed(),
      at = new Date();
    const first = { ...t.request, engine: 'google_ai_overview', transport: 'dataforseo' };
    const second = { ...first, taskId: t.tasks[1]!.id };
    const route = policy.providers.capacity.find(
      (row) => row.logical_engine === first.engine && row.transport_provider === first.transport,
    )!;
    for (let attempt = 1; attempt <= route.capacity!; attempt++) {
      const start = { ...first, attempt };
      expect((await acquireCapacity(db, start, runtime, at)).acquired).toBe(true); // NOSONAR
      await releaseCapacity(db, start, runtime, {}, at); // NOSONAR
    }
    const later = new Date(at.getTime() + 1000 / route.refill_tokens_per_second!);
    expect(await acquireCapacity(db, second, runtime, at)).toMatchObject({
      acquired: false,
      code: 'capacity_rate_limited',
      availableAt: later,
    });
    expect((await acquireCapacity(db, second, runtime, later)).acquired).toBe(true);
    await releaseCapacity(
      db,
      second,
      runtime,
      { rateLimited: true, retryAfterSeconds: 1000000 },
      later,
    );
    await releaseCapacity(db, second, runtime, { rateLimited: true, retryAfterSeconds: 0 }, later);
    const decision = await acquireCapacity(
      db,
      { ...first, attempt: route.capacity! + 1 },
      runtime,
      later,
    );
    expect(decision).toMatchObject({
      acquired: false,
      code: 'capacity_rate_limited',
      availableAt: new Date(later.getTime() + 60000),
    });
  });
});
describe('DataForSEO account identity compatibility', () => {
  const key = 'capacity-identity-test-key',
    cipher = createSecretCipher(key);
  const vectors = [
    ['  USER@Example.COM  ', 'a11a484b636deed1b5d02ffbcc02cbeb009cd47da4a7c13864b688404970f9e6'],
    [
      '\u0085Straße@EXAMPLE.COM\u0085',
      'c3c834cbb0fa050c0dd930b482089e403fae6b111adfe01ef4243f0bac472944',
    ],
    ['ΟΣ@example.com', 'ec7c019f038bb92c6b9fdf00775a8dae12fe68b48b69bb967265bac77def884b'],
    [
      '\ufeffUSER@example.com\ufeff',
      'db2d32a0ea9b0bb27db6abc634da419cabcb84cb0864ac7833ada2873219c432',
    ],
  ];
  const byok = (encrypted: string) => ({
    credential_source: 'byok',
    transport_provider: 'dataforseo',
    api_key_encrypted: encrypted,
  });
  it('retains the opaque pool through case normalization, Unicode and password rotation', () => {
    for (const [login, identity] of vectors)
      for (const password of ['old-password', 'rotated-password'])
        expect(
          connectionPoolIdentity(byok(cipher.encrypt(JSON.stringify({ login, password }))), key),
        ).toBe(identity);
  });
  it('refuses malformed stored credentials with a safe error', () => {
    const corrupt = cipher.encrypt('a-sensitive-credential-value');
    expect(() => connectionPoolIdentity(byok(corrupt), key)).toThrow(
      'Stored DataForSEO credential is unreadable',
    );
  });
});
