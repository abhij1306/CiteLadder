import { randomUUID } from 'node:crypto';

import { Hono, type Context } from 'hono';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

import { budget, spendBudget } from '../src/abuse/usage.ts';
import { WorkspaceContext } from '../src/auth/workspace.ts';
import { policy } from '../src/config.ts';
import type { AppEnv } from '../src/context.ts';
import { onError } from '../src/errors.ts';
import { purgeApiIdempotency, withIdempotency } from '../src/public-api/idempotency.ts';
import { publicApiHarness } from './public-api-support.ts';
import { holdClock } from './support.ts';

const { db, fixtures, withApiAccess, createKey } = publicApiHarness();

afterEach(async () => {
  await fixtures.cleanup();
});
afterAll(async () => {
  await db.destroy();
});

function idempotentApp(
  workspaceId: string,
  apiKeyId: string,
  handler: (c: Context<AppEnv>) => Promise<Response>,
) {
  const idempotent = new Hono<AppEnv>();
  idempotent.onError(onError);
  idempotent.use(async (c, next) => {
    c.set('workspace', new WorkspaceContext(workspaceId, 'owner'));
    c.set('apiKey', { id: apiKeyId, projectIds: null });
    await next();
  });
  idempotent.post('/write', (c) => withIdempotency(db, c, () => handler(c)));
  return idempotent;
}

describe('public API idempotency', () => {
  it('answers a retry of a failed write "outcome unknown", not "in progress"', async () => {
    const tenant = await withApiAccess(await fixtures.tenant());
    const { key } = await createKey(tenant, { scopes: ['prompts:write'] });
    const writes: string[] = [];
    const idempotent = idempotentApp(tenant.workspaceId, key.id, async (c) => {
      const kind = c.req.query('kind') ?? '';
      writes.push(kind);
      if (kind === 'throw') throw new Error('write crashed after commit');
      return c.json({ ok: false }, 503);
    });
    const send = (kind: string, idempotencyKey: string) =>
      idempotent.request(`/write?kind=${kind}`, {
        method: 'POST',
        headers: { 'idempotency-key': idempotencyKey, 'content-type': 'application/json' },
        body: '{}',
      });

    expect((await send('throw', 'crash-1')).status).toBe(500);
    expect((await send('unavailable', 'fail-1')).status).toBe(503);
    for (const [kind, idempotencyKey] of [
      ['throw', 'crash-1'],
      ['unavailable', 'fail-1'],
    ] as const) {
      const retry = await send(kind, idempotencyKey);
      expect(retry.status).toBe(409);
      expect(await retry.json()).toMatchObject({
        error: { code: 'idempotency_outcome_unknown', retryable: false },
      });
    }
    expect(writes).toEqual(['throw', 'unavailable']);
  });

  it('answers "in progress" while a claim is fresh and "outcome unknown" once it is stale', async () => {
    const tenant = await withApiAccess(await fixtures.tenant());
    const { key } = await createKey(tenant, { scopes: ['prompts:write'] });
    let finish = () => {};
    const running = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let started = () => {};
    const claimed = new Promise<void>((resolve) => {
      started = resolve;
    });
    const idempotent = idempotentApp(tenant.workspaceId, key.id, async (c) => {
      started();
      await running;
      return c.json({ ok: true }, 201);
    });
    const send = () =>
      idempotent.request('/write', {
        method: 'POST',
        headers: { 'idempotency-key': 'slow-1', 'content-type': 'application/json' },
        body: '{}',
      });

    const first = send();
    await claimed;
    const inProgress = await send();
    expect(inProgress.status).toBe(409);
    expect(await inProgress.json()).toMatchObject({
      error: { code: 'idempotency_conflict', retryable: true },
    });

    const stale = policy.public_api.idempotency.in_progress_max_seconds + 1;
    await db
      .updateTable('api_idempotency')
      .set({ created_at: new Date(Date.now() - stale * 1000) })
      .where('api_key_id', '=', key.id)
      .execute();
    const abandoned = await send();
    expect(abandoned.status).toBe(409);
    expect(await abandoned.json()).toMatchObject({
      error: { code: 'idempotency_outcome_unknown', retryable: false },
    });
    finish();
    expect((await first).status).toBe(201);
  });

  it('stops keeping responses once the workspace has stored its daily share, without refusing writes', async () => {
    holdClock();
    const tenant = await withApiAccess(await fixtures.tenant());
    const { key } = await createKey(tenant, { scopes: ['prompts:write'] });
    let writes = 0;
    const idempotent = idempotentApp(tenant.workspaceId, key.id, async (c) => {
      writes += 1;
      return c.json({ rows: 'x'.repeat(3000) }, 201);
    });
    const send = (idempotencyKey: string) =>
      idempotent.request('/write', {
        method: 'POST',
        headers: { 'idempotency-key': idempotencyKey, 'content-type': 'application/json' },
        body: '{}',
      });
    const stored = budget('public_api_stored_responses');
    await spendBudget(db, stored, tenant.workspaceId, { amount: stored.limit - 1 });
    expect((await send('kept')).status).toBe(201);
    expect((await send('kept')).headers.get('idempotent-replayed')).toBe('true');
    expect((await send('not-kept')).status).toBe(201);
    const replay = await send('not-kept');
    expect(replay.status).toBe(409);
    expect(await replay.json()).toMatchObject({
      error: {
        code: 'idempotency_conflict',
        retryable: false,
        message: expect.stringContaining('succeeded') as unknown,
      },
    });
    expect(writes).toBe(2);
  });

  it('purges every expired key in one pass, however many batches they fill', async () => {
    const tenant = await withApiAccess(await fixtures.tenant());
    const { key } = await createKey(tenant, { scopes: ['prompts:write'] });
    const row = (created_at: Date) => ({
      id: randomUUID(),
      workspace_id: tenant.workspaceId,
      api_key_id: key.id,
      idempotency_key: randomUUID(),
      request_hash: 'hash',
      status_code: 201,
      response_body: null,
      created_at,
    });
    const live = row(new Date());
    const expired = Array.from({ length: policy.public_api.idempotency.purge_batch + 1 }, () =>
      row(new Date(0)),
    );
    await db
      .insertInto('api_idempotency')
      .values([live, ...expired])
      .execute();
    await purgeApiIdempotency(db, new Date());
    const left = await db
      .selectFrom('api_idempotency')
      .select('id')
      .where('api_key_id', '=', key.id)
      .execute();
    expect(left).toEqual([{ id: live.id }]);
  });
});
