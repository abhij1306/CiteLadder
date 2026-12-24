import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.INTEGRATION_SYNC_ON_DEMAND_STORED_BYTES_PER_DAY = '20000';
  process.env.INTEGRATION_SYNC_BACKFILL_STORED_BYTES_PER_DAY = '30000';
  process.env.INTEGRATION_SYNC_BACKFILL_QUEUED_BYTES = '10000';
});

import { createApp } from '../src/app.ts';
import { addDays } from '../src/calendar-days.ts';
import { interactiveSyncCapacity } from '../src/config/execution.ts';
import { interactiveSyncSlots } from '../src/http/interactive-slots.ts';
import { insertImportArtifact } from '../src/integrations/import-artifacts.ts';
import { enqueuePostSyncProjections } from '../src/integrations/projections.ts';
import {
  enqueueHistoryBackfill,
  extendGrantedHistory,
} from '../src/integrations/history-backfill.ts';
import { enqueueSyncRun } from '../src/integrations/sync.ts';
import { seedIntegrationTarget } from './integration-fixtures.ts';
import { seedProject } from './referral-fixtures.ts';
import {
  Fixtures,
  sessionToken,
  testConfig,
  testDatabase,
  holdClock,
  TEST_SESSION_COOKIE,
} from './support.ts';

const config = testConfig({
  ABUSE_INTEGRATION_MAPPING_LIMIT: '1',
  ABUSE_INTEGRATION_TEST_LIMIT: '1',
});
const db = testDatabase(config);
const app = createApp(config, db);
const fixtures = new Fixtures(db);
let ownerId: string;

beforeAll(async () => {
  ownerId = await fixtures.user();
});
afterAll(async () => {
  delete process.env.INTEGRATION_SYNC_ON_DEMAND_STORED_BYTES_PER_DAY;
  await fixtures.cleanup();
  await db.destroy();
});

const seedTarget = () => seedIntegrationTarget({ db, fixtures, ownerId });
type Target = Omit<Awaited<ReturnType<typeof seedTarget>>, 'propertyRef'> & { propertyRef: string };

async function request(
  target: Target,
  { method, path, body }: { method: string; path: string; body?: unknown },
) {
  return app.request(`/api/v1/integrations/${path}`, {
    method,
    headers: {
      'x-workspace-id': target.workspaceId,
      cookie: `${TEST_SESSION_COOKIE}=${await sessionToken({ sub: ownerId, ver: 0 })}`,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

async function queue(target: Target, day: string, status = 'queued') {
  const run = await enqueueSyncRun(db, { ...target, windowStart: day, windowEnd: day });
  await db
    .updateTable('integration_sync_runs')
    .set({ status })
    .where('id', '=', run.sync_run_id)
    .execute();
  return run.sync_run_id;
}

async function sweep() {
  while (await extendGrantedHistory(db, () => true)); // NOSONAR
}

async function anotherProperty(target: Target, provider = target.provider): Promise<Target> {
  const mapping = await db
    .selectFrom('integration_property_mappings')
    .selectAll()
    .where('id', '=', target.mappingId)
    .executeTakeFirstOrThrow();
  const mappingId = randomUUID();
  const projectId = await seedProject(db, target.workspaceId);
  const propertyRef = `https://${mappingId}.test`;
  await db
    .insertInto('integration_property_mappings')
    .values({
      ...mapping,
      provider,
      id: mappingId,
      project_id: projectId,
      property_ref: propertyRef,
    })
    .execute();
  return { ...target, provider, mappingId, projectId, propertyRef };
}

const daysAgo = (days: number) => addDays(new Date().toISOString().slice(0, 10), -days);

const runStatuses = async (target: Target) =>
  (
    await db
      .selectFrom('integration_sync_runs')
      .select('status')
      .where('mapping_id', '=', target.mappingId)
      .orderBy('window_start')
      .execute()
  ).map((run) => run.status);

describe('retired properties', () => {
  it.each([
    ['removing the property', (target: Target) => `mappings/${target.mappingId}`],
    ['disconnecting the account', (target: Target) => target.connectionId],
  ])('%s cancels its waiting syncs and leaves running and other work', async (_, path) => {
    const target = await seedTarget();
    const other = await seedTarget();
    await queue(target, daysAgo(9));
    await queue(target, daysAgo(8), 'retry_wait');
    await queue(target, daysAgo(7), 'running');
    await queue(target, daysAgo(6), 'succeeded');
    await queue(other, daysAgo(9));
    expect((await request(target, { method: 'DELETE', path: path(target) })).status).toBe(204);
    expect(await runStatuses(target)).toEqual(['cancelled', 'cancelled', 'running', 'succeeded']);
    expect(await runStatuses(other)).toEqual(['queued']);
  });
});

describe('request budgets', () => {
  it('limits property choices per workspace', async () => {
    holdClock();
    const target = await seedTarget();
    const save = (at: Target) =>
      request(at, {
        method: 'POST',
        path: `${at.connectionId}/mappings`,
        body: { provider: 'gsc', property_ref: at.propertyRef, project_id: at.projectId },
      });
    expect((await save(target)).status).toBe(201);
    expect((await save(target)).status).toBe(429);
    expect((await save(await seedTarget())).status).toBe(201);
  });
  it('limits connection tests per workspace', async () => {
    holdClock();
    const target = await seedTarget();
    const test = () => request(target, { method: 'POST', path: `${target.connectionId}/test` });
    expect((await test()).status).toBe(200);
    expect((await test()).status).toBe(429);
  });
});

it('leaves a sync queued for the runner while every in-request sync slot is taken', async () => {
  const target = await seedTarget();
  const runId = await queue(target, daysAgo(9));
  const work = () =>
    request(target, { method: 'POST', path: `${target.connectionId}/run?sync_run_id=${runId}` });
  const slots = Array.from({ length: interactiveSyncCapacity.slots }, () =>
    interactiveSyncSlots.acquire({ workspaceId: randomUUID(), userId: randomUUID() }),
  );
  try {
    expect((await work()).status).toBe(200);
    expect(await runStatuses(target)).toEqual(['queued']);
  } finally {
    for (const slot of slots) slot.release();
  }
  expect((await work()).status).toBe(200);
  expect(await runStatuses(target)).not.toEqual(['queued']);
});

it('leaves a Merchant Center sync queued for the runner with every in-request slot free', async () => {
  const target = await seedIntegrationTarget({
    db,
    fixtures,
    ownerId,
    provider: 'merchant_center',
  });
  const runId = await queue(target, daysAgo(1));
  for (const query of [`sync_run_id=${runId}`, `mapping_id=${target.mappingId}`]) {
    const path = `${target.connectionId}/run?${query}`;
    expect((await request(target, { method: 'POST', path })).status).toBe(200);
    expect(await runStatuses(target)).toEqual(['queued']);
  }
});

describe('stored sync volume', () => {
  const largeImport = (target: Target, runId: string) =>
    insertImportArtifact(db, {
      id: randomUUID(),
      sync_run_id: runId,
      connection_id: target.connectionId,
      workspace_id: target.workspaceId,
      provider: target.provider,
      dataset: 'gsc_day_daily',
      query_snapshot: '{}',
      payload_hash: 'test',
      fetched_at: new Date(),
      row_count: 0,
      payload: JSON.stringify({ rows: [randomBytes(20000).toString('base64')] }),
      extract_metadata: '{}',
      created_at: new Date(),
    });
  const settle = (runId: string, changes: Record<string, unknown>) =>
    db.updateTable('integration_sync_runs').set(changes).where('id', '=', runId).execute();

  it('pauses on-demand syncs of a workspace past its daily volume, not scheduled ones', async () => {
    const target = await seedTarget();
    const runId = await queue(target, daysAgo(9), 'succeeded');
    await largeImport(target, runId);
    await expect(queue(target, daysAgo(8))).rejects.toMatchObject({ status: 429 });
    expect((await enqueueSyncRun(db, { ...target, syncKind: 'scheduled' })).status).toBe('queued');
    await settle(runId, { created_at: new Date(Date.now() - 25 * 3600_000) });
    expect(await queue(target, daysAgo(8))).toEqual(expect.any(String));
  });

  it('queues a failed history window three times a day, and none past the daily history volume', async () => {
    const target = await seedTarget();
    const statuses = async () => {
      await enqueueHistoryBackfill(db, target);
      return (await runStatuses(target)).toSorted();
    };
    const fail = (changes: Record<string, unknown> = {}) =>
      db
        .updateTable('integration_sync_runs')
        .set({ status: 'failed', ...changes })
        .where('mapping_id', '=', target.mappingId)
        .execute();
    expect(await statuses()).toEqual(['queued']);
    await fail();
    expect(await statuses()).toEqual(['failed', 'queued']);
    await fail();
    expect(await statuses()).toEqual(['failed', 'failed', 'queued']);
    await fail();
    expect(await statuses()).toEqual(['failed', 'failed', 'failed']);
    await fail({ created_at: new Date(Date.now() - 25 * 3600_000) });
    expect(await statuses()).toEqual(['failed', 'failed', 'failed', 'queued']);

    const { id } = await db
      .selectFrom('integration_sync_runs')
      .select('id')
      .where('mapping_id', '=', target.mappingId)
      .where('status', '=', 'queued')
      .executeTakeFirstOrThrow();
    await settle(id, { status: 'failed' });
    await largeImport(target, id);
    await largeImport(target, id);
    expect(await statuses()).toEqual(['failed', 'failed', 'failed', 'failed']);
    await settle(id, { created_at: new Date(Date.now() - 25 * 3600_000) });
    expect(await statuses()).toEqual(['failed', 'failed', 'failed', 'failed', 'queued']);
  });

  it('counts imports of a workspace that are still queued toward its daily history volume', async () => {
    const first = await seedTarget();
    const others = [];
    for (let index = 0; index < 3; index += 1) others.push(await anotherProperty(first)); // NOSONAR
    for (const target of [first, ...others]) await enqueueHistoryBackfill(db, target); // NOSONAR
    const queued = await db
      .selectFrom('integration_sync_runs')
      .select('id')
      .where('workspace_id', '=', first.workspaceId)
      .where('status', '=', 'queued')
      .execute();
    expect(queued).toHaveLength(2);
  });

  it('imports the newest history first, and what the daily volume refused once it allows more', async () => {
    const first = await seedTarget();
    const [property, refused] = [await anotherProperty(first, 'ga4'), await anotherProperty(first)];
    await enqueueHistoryBackfill(db, first);
    const history = async ({ mappingId }: Target) =>
      (
        await db
          .selectFrom('integration_sync_runs')
          .select([
            sql<string>`window_start::text`.as('from'),
            sql<string>`window_end::text`.as('through'),
          ])
          .where('mapping_id', '=', mappingId)
          .orderBy('window_start')
          .execute()
      ).map(({ from, through }) => ({ from, through }));
    await enqueueHistoryBackfill(db, property);
    await enqueueHistoryBackfill(db, refused);
    const [newest] = await history(property);
    expect(await history(property)).toHaveLength(1);
    expect(newest!.through >= daysAgo(2)).toBe(true);
    expect(await history(refused)).toEqual([]);

    const dayLater = () =>
      db
        .updateTable('integration_sync_runs')
        .set({ status: 'succeeded', created_at: new Date(Date.now() - 25 * 3600_000) })
        .where('workspace_id', '=', first.workspaceId)
        .execute();
    await dayLater();
    await sweep();
    const [older] = await history(property);
    expect(older!.through).toBe(addDays(newest!.from, -1));
    expect(await history(refused)).toHaveLength(1);
  });

  it('counts the sync a property choice queues, and still queues the first one', async () => {
    const target = await seedIntegrationTarget({
      db,
      fixtures,
      ownerId,
      provider: 'merchant_center',
    });
    const choose = () => enqueueHistoryBackfill(db, target);
    await choose();
    const first = await db
      .selectFrom('integration_sync_runs')
      .select(['id', 'sync_kind'])
      .where('mapping_id', '=', target.mappingId)
      .executeTakeFirstOrThrow();
    expect(first.sync_kind).toBe('catch_up');
    await settle(first.id, { status: 'succeeded' });
    await largeImport(target, first.id);
    await choose();
    expect(await runStatuses(target)).toEqual(['succeeded']);
    await settle(first.id, { created_at: new Date(Date.now() - 25 * 3600_000) });
    await choose();
    expect((await runStatuses(target)).toSorted()).toEqual(['queued', 'succeeded']);
  });
});

it('shares one queued AI referral refresh between syncs of the same window', async () => {
  const target = await seedTarget();
  for (const id of [randomUUID(), randomUUID()])
    await db.transaction().execute((trx) =>
      enqueuePostSyncProjections(
        trx,
        {
          id,
          connection_id: target.connectionId,
          workspace_id: target.workspaceId,
          project_id: target.projectId,
          window_start: '2026-07-01',
          window_end: '2026-07-28',
          resync_seq: 0,
        },
        true,
      ),
    );
  const queued = await db
    .selectFrom('analytics_tasks')
    .select('payload')
    .where('workspace_id', '=', target.workspaceId)
    .where('task_kind', '=', 'ai_referrals_snapshot_refresh')
    .execute();
  expect(queued).toHaveLength(1);
  expect(queued[0]!.payload).toMatchObject({
    window_start: '2026-07-01',
    window_end: '2026-07-28',
  });
});
