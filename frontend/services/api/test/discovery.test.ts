import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.ts';
import { completeDiscovery, createDiscovery, discoveryRow } from '../src/projects/discovery.ts';
import { readProject } from '../src/projects/service.ts';
import { discoveryComplete, discoveryCreate } from '../src/projects/discovery-inputs.ts';
import { FetchError, type WebsiteFetcher } from '../src/safe-fetch.ts';
import { DISCOVERY_LANE, TaskQueue } from '../src/queue/task-queue.ts';
import { recoverDiscoveryLeases } from '../src/queue/recovery.ts';
import { withTaskCalls } from '../src/queue/task-calls.ts';
import { DiscoveryWorker } from '../src/workers/discovery-worker.ts';
import {
  TEST_SESSION_COOKIE,
  Fixtures,
  sessionToken,
  testConfig,
  testDatabase,
  databaseFault,
  holdClock,
} from './support.ts';
import { gatewayCalls } from '../src/models/gateway.ts';
import { ModelError } from '../src/models/http.ts';
import { policy } from '../src/config.ts';
import { recordingMeter } from './meter-fixtures.ts';

const input = discoveryCreate.parse({
  brand_name: 'Acme',
  website_url: 'acme.com',
  primary_market: 'US',
});
const completion = discoveryComplete.parse({
  profile: { category: 'Analytics consultancy' },
  domains: ['acme.com'],
});
const fetcher: WebsiteFetcher = vi.fn(async (url) => ({
  url,
  status: 200,
  contentType: 'text/html',
  body: Buffer.from(
    '<html><head><title>Acme</title></head><body>Analytics services for businesses.</body></html>',
  ),
}));

it('rejects an oversized selected-domain batch before website resolution', () => {
  expect(
    discoveryComplete.safeParse({
      ...completion,
      competitors: [{ name: 'Globex', domains: Array.from({ length: 1000 }, () => 'globex.com') }],
    }).success,
  ).toBe(false);
});

describe('durable onboarding', () => {
  const db = testDatabase();
  const fixtures = new Fixtures(db);
  const workspaces: string[] = [];
  afterEach(async () => {
    if (workspaces.length)
      await db
        .updateTable('brand_discovery_tasks')
        .set({ status: 'succeeded', completed_at: new Date() })
        .where('workspace_id', 'in', workspaces)
        .execute();
  });
  afterAll(async () => {
    await fixtures.cleanup();
    await db.destroy();
  });
  async function tenant() {
    const userId = await fixtures.user();
    const workspaceId = await fixtures.ownedWorkspace(userId);
    workspaces.push(workspaceId);
    return { userId, workspaceId };
  }
  async function ready(workspaceId: string) {
    const row = await createDiscovery(db, workspaceId, input, randomUUID());
    await db
      .insertInto('brand_research_snapshots')
      .values({
        id: randomUUID(),
        workspace_id: workspaceId,
        discovery_id: row.id,
        research_version: '1',
        provider: '',
        model: '',
        method: 'recorded-test',
        extracted_fields: JSON.stringify({
          themes: ['Price', 'Delivery speed'],
          brand_names: ['The Acme'],
        }),
        field_confidence: '{}',
        warnings: '[]',
        created_at: new Date(),
      })
      .execute();
    await db
      .updateTable('brand_discoveries')
      .set({ status: 'ready' })
      .where('id', '=', row.id)
      .execute();
    return row;
  }

  it('admits only the requested workspace discovery once across interactive and background claims', async () => {
    const a = await tenant(),
      b = await tenant();
    const older = await createDiscovery(db, b.workspaceId, input, randomUUID());
    const selected = await createDiscovery(db, a.workspaceId, input, randomUUID());
    const worker = new DiscoveryWorker(db, { fetcher, gateway: null, env: {} });
    const target = { workspaceId: a.workspaceId, discoveryId: selected.id };
    expect(await worker.claim('foreign', { ...target, workspaceId: b.workspaceId })).toBeNull();
    const held = await worker.claim('other-workspace', {
      workspaceId: b.workspaceId,
      discoveryId: older.id,
    });
    expect(held?.discovery_id).toBe(older.id);
    const claims = await Promise.all([
      worker.claim('interactive', target),
      worker.claim('second-tab', target),
      worker.claim('background'),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    const claimed = claims.find((task) => task !== null)!;
    expect(claimed.discovery_id).toBe(selected.id);
    await worker.finish(claimed, claimed.lease_owner!, null, null);
    expect(await worker.runOnce('replay', target)).toBe(false);
  });

  it('runs a targeted discovery without claiming an older discovery in another workspace', async () => {
    const a = await tenant(),
      b = await tenant();
    const older = await createDiscovery(db, b.workspaceId, input, randomUUID());
    const selected = await createDiscovery(db, a.workspaceId, input, randomUUID());
    const worker = new DiscoveryWorker(db, { fetcher, gateway: null, env: {} });
    const target = { workspaceId: a.workspaceId, discoveryId: selected.id };
    expect(await worker.runOnce('interactive', target)).toBe(true);
    expect((await discoveryRow(db, a.workspaceId, selected.id)).status).toBe('ready');
    expect((await discoveryRow(db, b.workspaceId, older.id)).status).toBe('queued');
    expect(await worker.runOnce('replay', target)).toBe(false);
    expect(
      await db
        .selectFrom('brand_research_snapshots')
        .select('id')
        .where('discovery_id', '=', selected.id)
        .execute(),
    ).toHaveLength(1);
  });

  it('aborts interactive network work and leaves its task available for bounded background retry', async () => {
    const t = await tenant();
    const selected = await createDiscovery(db, t.workspaceId, input, randomUUID());
    const controller = new AbortController();
    const network: WebsiteFetcher = async (_url, options) => {
      controller.abort(new Error('interactive deadline'));
      options.signal!.throwIfAborted();
      throw new Error('unreachable');
    };
    const worker = new DiscoveryWorker(db, { fetcher: network, gateway: null, env: {} });
    const target = { workspaceId: t.workspaceId, discoveryId: selected.id };
    await worker.runOnce('interactive-timeout', target, controller.signal);
    const task = await db
      .selectFrom('brand_discovery_tasks')
      .selectAll()
      .where('discovery_id', '=', selected.id)
      .executeTakeFirstOrThrow();
    expect(task).toMatchObject({ status: 'retry_wait', attempt_count: 0, lease_owner: null });
    expect(await worker.claim('too-early', target)).toBeNull();
    await db
      .updateTable('brand_discovery_tasks')
      .set({ available_at: new Date(0) })
      .where('id', '=', task.id)
      .execute();
    await new DiscoveryWorker(db, { fetcher, gateway: null, env: {} }).runOnce(
      'background-retry',
      target,
    );
    expect((await discoveryRow(db, t.workspaceId, selected.id)).status).toBe('ready');
  });

  it('authorizes interactive execution before admission and returns a persisted terminal replay', async () => {
    const a = await tenant(),
      b = await tenant();
    const selected = await ready(a.workspaceId);
    const app = createApp(testConfig(), db);
    const headers = {
      cookie: `${TEST_SESSION_COOKIE}=${await sessionToken({ sub: b.userId, ver: 0 })}`,
    };
    const url = `/api/v1/brand-discoveries/${selected.id}/run`;
    expect((await app.request(url, { method: 'POST', headers })).status).toBe(404);
    const viewer = await fixtures.user();
    await fixtures.member(a.workspaceId, viewer, 'viewer');
    headers.cookie = `${TEST_SESSION_COOKIE}=${await sessionToken({ sub: viewer, ver: 0 })}`;
    expect((await app.request(url, { method: 'POST', headers })).status).toBe(403);
    headers.cookie = `${TEST_SESSION_COOKIE}=${await sessionToken({ sub: a.userId, ver: 0 })}`;
    const response = await app.request(url, { method: 'POST', headers });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: selected.id, status: 'ready' });
  });

  it('freezes configured attempts on creation and preserves them on idempotent replay', async () => {
    const t = await tenant();
    const key = randomUUID();
    vi.stubEnv('BRAND_DISCOVERY_MAXIMUM_ATTEMPTS', '7');
    try {
      const created = await createDiscovery(db, t.workspaceId, input, key);
      vi.stubEnv('BRAND_DISCOVERY_MAXIMUM_ATTEMPTS', '9');
      expect((await createDiscovery(db, t.workspaceId, input, key)).id).toBe(created.id);
      const task = await db
        .selectFrom('brand_discovery_tasks')
        .selectAll()
        .where('workspace_id', '=', t.workspaceId)
        .where('discovery_id', '=', created.id)
        .executeTakeFirstOrThrow();
      expect(task).toMatchObject({ max_attempts: 7, status: 'queued', attempt_count: 0 });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('bounds active and daily discoveries per workspace while replays stay free', async () => {
    holdClock();
    const [t, other] = [await tenant(), await tenant()];
    vi.stubEnv('ABUSE_ACTIVE_BRAND_DISCOVERIES_PER_WORKSPACE', '2');
    vi.stubEnv('ABUSE_BRAND_DISCOVERIES_PER_WORKSPACE_DAILY', '3');
    try {
      const key = randomUUID();
      const first = await createDiscovery(db, t.workspaceId, input, key);
      await createDiscovery(db, t.workspaceId, input, randomUUID());
      await expect(createDiscovery(db, t.workspaceId, input, randomUUID())).rejects.toMatchObject({
        status: 429,
      });
      expect((await createDiscovery(db, t.workspaceId, input, key)).id).toBe(first.id);
      await db
        .updateTable('brand_discovery_tasks')
        .set({ status: 'succeeded' })
        .where('workspace_id', '=', t.workspaceId)
        .execute();
      await createDiscovery(db, t.workspaceId, input, randomUUID());
      await expect(createDiscovery(db, t.workspaceId, input, randomUUID())).rejects.toMatchObject({
        status: 429,
      });
      expect((await createDiscovery(db, other.workspaceId, input, randomUUID())).status).toBe(
        'queued',
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('reclaims leases once across sweepers, bounds batches and atomically reconciles exhausted parents', async () => {
    const first = await tenant(),
      second = await tenant();
    const retry = await createDiscovery(db, first.workspaceId, input, randomUUID());
    const failed = await createDiscovery(db, second.workspaceId, input, randomUUID());
    const completed = await ready(second.workspaceId);
    const ids = [retry.id, failed.id, completed.id];
    await db
      .updateTable('brand_discovery_tasks')
      .set({
        status: 'running',
        lease_owner: 'dead-worker',
        lease_expires_at: new Date(Date.now() - 1000),
        attempt_count: 1,
        max_attempts: 2,
      })
      .where('discovery_id', 'in', ids)
      .execute();
    await db
      .updateTable('brand_discovery_tasks')
      .set({ attempt_count: 0 })
      .where('discovery_id', '=', retry.id)
      .execute();
    const stale = await db
      .selectFrom('brand_discovery_tasks')
      .selectAll()
      .where('discovery_id', '=', retry.id)
      .executeTakeFirstOrThrow();
    const counts = await Promise.all([
      recoverDiscoveryLeases(db, 1),
      recoverDiscoveryLeases(db, 1),
    ]);
    expect(counts.reduce((a, b) => a + b, 0)).toBe(2);
    expect(await recoverDiscoveryLeases(db, 1)).toBe(1);
    expect(await recoverDiscoveryLeases(db)).toBe(0);
    const tasks = await db
      .selectFrom('brand_discovery_tasks')
      .select(['discovery_id', 'status', 'attempt_count', 'lease_owner', 'completed_at'])
      .where('discovery_id', 'in', ids)
      .execute();
    expect(tasks.find((task) => task.discovery_id === retry.id)).toMatchObject({
      status: 'retry_wait',
      attempt_count: 1,
      lease_owner: null,
      completed_at: null,
    });
    expect(tasks.find((task) => task.discovery_id === failed.id)).toMatchObject({
      status: 'failed',
      attempt_count: 2,
      lease_owner: null,
    });
    expect(await discoveryRow(db, second.workspaceId, failed.id)).toMatchObject({
      status: 'failed',
      warnings: ['research_degraded'],
    });
    expect(await discoveryRow(db, second.workspaceId, completed.id)).toMatchObject({
      status: 'ready',
    });
    const queue = new TaskQueue(db, DISCOVERY_LANE, {
      leaseTtlSeconds: 30,
      now: () => new Date(Date.now() - 86400000),
    });
    expect(await queue.heartbeat(stale.id, 'dead-worker', stale.workspace_id)).toBe(false);
    expect(await queue.fence(db, stale, 'dead-worker')).toBeUndefined();
  });
  it('rejects completion without persisted research and overlapping competitor domains', async () => {
    const t = await tenant();
    const missing = await createDiscovery(db, t.workspaceId, input, randomUUID());
    await db
      .updateTable('brand_discoveries')
      .set({ status: 'ready' })
      .where('id', '=', missing.id)
      .execute();
    await expect(
      completeDiscovery(db, t.workspaceId, t.userId, missing.id, completion, randomUUID()),
    ).rejects.toMatchObject({ status: 409, message: 'Discovery research is unavailable' });
    const row = await ready(t.workspaceId);
    await expect(
      completeDiscovery(
        db,
        t.workspaceId,
        t.userId,
        row.id,
        discoveryComplete.parse({
          ...completion,
          competitors: [
            { name: 'Globex', domains: ['globex.com'] },
            { name: 'Other name', domains: ['www.globex.com'] },
          ],
        }),
        randomUUID(),
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect((await discoveryRow(db, t.workspaceId, row.id)).project_id).toBeNull();
  });
  it('accepts concurrent idempotent requests once with one committed queue row', async () => {
    const t = await tenant();
    const key = randomUUID();
    const rows = await Promise.all([
      createDiscovery(db, t.workspaceId, input, key),
      createDiscovery(db, t.workspaceId, input, key),
    ]);
    expect(rows[0]!.id).toBe(rows[1]!.id);
    const tasks = await db
      .selectFrom('brand_discovery_tasks')
      .selectAll()
      .where('discovery_id', '=', rows[0]!.id)
      .execute();
    expect(tasks).toHaveLength(1);
  });
  it('scopes discovery routes to the workspace and its writers over HTTP', async () => {
    const a = await tenant(),
      b = await tenant();
    const app = createApp(testConfig(), db);
    const as = async (userId: string) => ({
      cookie: `${TEST_SESSION_COOKIE}=${await sessionToken({ sub: userId, ver: 0 })}`,
      'content-type': 'application/json',
      'idempotency-key': randomUUID(),
    });
    const queued = await createDiscovery(db, a.workspaceId, input, randomUUID());
    const reviewed = await ready(a.workspaceId);
    const read = (id: string, userId: string) =>
      as(userId).then((headers) => app.request(`/api/v1/brand-discoveries/${id}`, { headers }));
    const complete = (id: string, userId: string, body: unknown) =>
      as(userId).then((headers) =>
        app.request(`/api/v1/brand-discoveries/${id}/complete`, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
        }),
      );
    expect((await read(queued.id, a.userId)).status).toBe(200);
    expect((await read(queued.id, b.userId)).status).toBe(404);
    const viewer = await fixtures.user();
    await fixtures.member(a.workspaceId, viewer, 'viewer');
    const create = await app.request('/api/v1/brand-discoveries', {
      method: 'POST',
      headers: await as(viewer),
      body: JSON.stringify(input),
    });
    expect(create.status).toBe(403);
    expect((await complete(reviewed.id, viewer, completion)).status).toBe(403);
    const six = Array.from({ length: 6 }, (_, index) => ({
      name: `Peer ${index}`,
      domains: [`peer-${index}.example`],
    }));
    expect(
      (await complete(reviewed.id, a.userId, { ...completion, competitors: six })).status,
    ).toBe(422);
    expect((await complete(queued.id, a.userId, completion)).status).toBe(409);
    expect((await discoveryRow(db, a.workspaceId, reviewed.id)).project_id).toBeNull();
  });
  it('runs a finished discovery again as a new workspace-scoped discovery without resetting the old task', async () => {
    const a = await tenant(),
      b = await tenant();
    const app = createApp(testConfig(), db);
    const rerun = async (id: string, userId: string, key = randomUUID()) =>
      app.request(`/api/v1/brand-discoveries/${id}/rerun`, {
        method: 'POST',
        headers: {
          cookie: `${TEST_SESSION_COOKIE}=${await sessionToken({ sub: userId, ver: 0 })}`,
          'idempotency-key': key,
        },
      });
    const failed = await createDiscovery(db, a.workspaceId, input, randomUUID());
    await db
      .updateTable('brand_discoveries')
      .set({ status: 'failed', error_code: 'brand_identity_unavailable' })
      .where('id', '=', failed.id)
      .execute();
    await db
      .updateTable('brand_discovery_tasks')
      .set({ status: 'failed', attempt_count: 3, completed_at: new Date() })
      .where('discovery_id', '=', failed.id)
      .execute();
    expect((await rerun(failed.id, b.userId)).status).toBe(404);
    const key = randomUUID();
    const response = await rerun(failed.id, a.userId, key);
    expect(response.status).toBe(202);
    const started = (await response.json()) as { id: string; status: string };
    expect(started.status).toBe('queued');
    expect(started.id).not.toBe(failed.id);
    await db
      .updateTable('brand_discoveries')
      .set({ status: 'project_created' })
      .where('id', '=', failed.id)
      .execute();
    expect(((await (await rerun(failed.id, a.userId, key)).json()) as { id: string }).id).toBe(
      started.id,
    );
    expect((await discoveryRow(db, a.workspaceId, started.id)).input_data).toMatchObject({
      brand_name: 'Acme',
      website_url: 'https://acme.com/',
      primary_market: 'US',
    });
    expect(
      await db
        .selectFrom('brand_discovery_tasks')
        .select(['discovery_id', 'status', 'attempt_count'])
        .where('discovery_id', 'in', [failed.id, started.id])
        .orderBy('created_at')
        .execute(),
    ).toEqual([
      { discovery_id: failed.id, status: 'failed', attempt_count: 3 },
      { discovery_id: started.id, status: 'queued', attempt_count: 0 },
    ]);
    expect((await rerun(started.id, a.userId)).status).toBe(409);
  });
  it('completes once atomically without prompts or a crawl and freezes reviewed input', async () => {
    const t = await tenant();
    const row = await ready(t.workspaceId);
    const key = randomUUID();
    const outcomes = await Promise.all([
      completeDiscovery(db, t.workspaceId, t.userId, row.id, completion, key),
      completeDiscovery(db, t.workspaceId, t.userId, row.id, completion, key),
    ]);
    expect(outcomes[0]!.project_id).toBe(outcomes[1]!.project_id);
    const projectId = outcomes[0]!.project_id!;
    const sets = await db
      .selectFrom('prompt_sets')
      .selectAll()
      .where('project_id', '=', projectId)
      .execute();
    expect(sets).toHaveLength(1);
    expect(
      await db
        .selectFrom('prompts')
        .select('id')
        .where('prompt_set_id', '=', sets[0]!.id)
        .execute(),
    ).toEqual([]);
    expect(
      await db.selectFrom('site_crawls').select('id').where('project_id', '=', projectId).execute(),
    ).toEqual([]);
    const profile = await db
      .selectFrom('brand_profiles')
      .select('business_context')
      .where('project_id', '=', projectId)
      .executeTakeFirstOrThrow();
    expect(profile.business_context).toMatchObject({
      category: 'Analytics consultancy',
      field_sources: { category: 'reviewed', primary_market: 'reviewed' },
    });
    expect(
      await db
        .selectFrom('project_themes')
        .select(['name', 'source', 'workspace_id'])
        .where('project_id', '=', projectId)
        .orderBy('position')
        .execute(),
    ).toEqual([
      { name: 'Price', source: 'research', workspace_id: t.workspaceId },
      { name: 'Delivery speed', source: 'research', workspace_id: t.workspaceId },
    ]);
    expect(
      (await readProject(db, { workspaceId: t.workspaceId, projectId })).brand.aliases,
    ).toEqual(['The Acme']);
    await expect(
      completeDiscovery(db, t.workspaceId, t.userId, row.id, completion, 'different'),
    ).rejects.toMatchObject({ status: 409 });
    await db.deleteFrom('projects').where('id', '=', projectId).execute();
    await expect(discoveryRow(db, t.workspaceId, row.id)).rejects.toMatchObject({ status: 404 });
  });
  it('creates the project with reviewed competitors without fetching their websites', async () => {
    const t = await tenant();
    const row = await ready(t.workspaceId);
    const selected = discoveryComplete.parse({
      ...completion,
      competitors: [{ name: 'Globex', domains: ['www.globex.com'] }],
    });
    const network = vi.spyOn(globalThis, 'fetch');
    try {
      const result = await completeDiscovery(
        db,
        t.workspaceId,
        t.userId,
        row.id,
        selected,
        randomUUID(),
      );
      expect(result.project_id).not.toBeNull();
      expect(network).not.toHaveBeenCalled();
    } finally {
      network.mockRestore();
    }
    expect((await discoveryRow(db, t.workspaceId, row.id)).competitors).toEqual([
      { name: 'Globex', aliases: [], domains: ['globex.com'] },
    ]);
  });
  it('research persists a degraded review and immutable provenance using recorded responses', async () => {
    const t = await tenant();
    const row = await createDiscovery(db, t.workspaceId, input, randomUUID());
    const worker = new DiscoveryWorker(db, { fetcher, gateway: null, env: {} });
    const target = { workspaceId: t.workspaceId, discoveryId: row.id };
    await worker.runOnce('test-worker', target);
    const after = await discoveryRow(db, t.workspaceId, row.id);
    expect(after).toMatchObject({ status: 'ready', project_id: null });
    expect(after.warnings).toContain('research_degraded');
    const snapshot = await db
      .selectFrom('brand_research_snapshots')
      .selectAll()
      .where('discovery_id', '=', row.id)
      .executeTakeFirstOrThrow();
    expect(snapshot).toMatchObject({
      method: 'first_party+keenable_search+structured_models',
      extracted_fields: { review_state: 'unreviewed', identity_status: null },
    });
    expect(snapshot).not.toHaveProperty('evidence');
    expect(snapshot.extracted_fields).not.toHaveProperty('evidence_manifest');
    expect(await worker.runOnce('test-worker', target)).toBe(false);
  });
  it('retries a timed-out identity and then fails with its own code, never an empty ready review', async () => {
    const t = await tenant();
    const row = await createDiscovery(db, t.workspaceId, input, randomUUID());
    const complete = vi.fn(async (_system: string) => {
      throw new ModelError('timeout');
    });
    const gateway = {
      model: 'test-model',
      maxOutputTokens: 100,
      baseUrlHost: 'model.example',
      adapter: 'openai_compatible' as const,
      converse: vi.fn(),
      ...gatewayCalls(complete),
    };
    const worker = new DiscoveryWorker(db, {
      fetcher,
      gateway,
      env: {},
      meter: () => recordingMeter().meter,
    });
    const target = { workspaceId: t.workspaceId, discoveryId: row.id };
    await worker.runOnce('identity-timeout', target);
    const task = await db
      .selectFrom('brand_discovery_tasks')
      .selectAll()
      .where('discovery_id', '=', row.id)
      .executeTakeFirstOrThrow();
    expect(task).toMatchObject({
      status: 'retry_wait',
      attempt_count: 1,
      error_code: 'brand_identity_unavailable',
    });
    expect((await discoveryRow(db, t.workspaceId, row.id)).status).toBe('running');
    await db
      .updateTable('brand_discovery_tasks')
      .set({ available_at: new Date(0), max_attempts: 2 })
      .where('id', '=', task.id)
      .execute();
    await worker.runOnce('identity-timeout-final', target);
    expect(await discoveryRow(db, t.workspaceId, row.id)).toMatchObject({
      status: 'failed',
      error_code: 'brand_identity_unavailable',
      competitors: [],
    });
    expect(
      complete.mock.calls.filter(
        ([system]) => system === policy.discovery.constants.identity_research_system_prompt,
      ),
    ).toHaveLength(2);
    expect(
      await db
        .selectFrom('brand_research_snapshots')
        .select('id')
        .where('discovery_id', '=', row.id)
        .execute(),
    ).toEqual([]);
  });
  it('claimers do not share a task and expired owners cannot write terminal results', async () => {
    const t = await tenant();
    const row = await createDiscovery(db, t.workspaceId, input, randomUUID());
    const worker = new DiscoveryWorker(db, { fetcher, gateway: null, env: {} });
    const target = { workspaceId: t.workspaceId, discoveryId: row.id };
    const claimed = await Promise.all([worker.claim('one', target), worker.claim('two', target)]);
    expect(claimed.filter(Boolean)).toHaveLength(1);
    const task = claimed.find((item) => item !== null)!;
    expect(task.discovery_id).toBe(row.id);
    expect(await worker.queue.heartbeat(task.id, task.lease_owner!, task.workspace_id)).toBe(true);
    await db
      .updateTable('brand_discovery_tasks')
      .set({ lease_expires_at: new Date(Date.now() - 1) })
      .where('id', '=', task.id)
      .execute();
    expect(await worker.queue.heartbeat(task.id, task.lease_owner!, task.workspace_id)).toBe(false);
    await worker.finish(task, task.lease_owner!, null, new FetchError('site_not_found'));
    expect((await discoveryRow(db, t.workspaceId, row.id)).status).toBe('queued');
  });
  it('stops renewing a lease that recovery reclaimed and the same owner claimed again', async () => {
    const t = await tenant();
    const row = await createDiscovery(db, t.workspaceId, input, randomUUID());
    const reclaimed = {
      attempt_count: 1,
      heartbeat_at: new Date('2026-01-01T00:00:00Z'),
      lease_expires_at: new Date(Date.now() + 60_000),
    };
    const network: WebsiteFetcher = async (url, options) => {
      await db
        .updateTable('brand_discovery_tasks')
        .set(reclaimed)
        .where('discovery_id', '=', row.id)
        .execute();
      await sleep(400);
      options.signal!.throwIfAborted();
      return fetcher(url, options);
    };
    const worker = new DiscoveryWorker(db, {
      fetcher: network,
      gateway: null,
      env: { BRAND_DISCOVERY_HEARTBEAT_INTERVAL_SECONDS: '0.05' },
    });
    await worker.runOnce('same-owner', { workspaceId: t.workspaceId, discoveryId: row.id });
    expect(
      await db
        .selectFrom('brand_discovery_tasks')
        .select(['status', 'lease_owner', 'attempt_count', 'heartbeat_at', 'lease_expires_at'])
        .where('discovery_id', '=', row.id)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: 'running', lease_owner: 'same-owner', ...reclaimed });
  });
  it('loses write permission when the lease expires while waiting for a discovery lock', async () => {
    const t = await tenant();
    const row = await createDiscovery(db, t.workspaceId, input, randomUUID());
    const worker = new DiscoveryWorker(db, { fetcher, gateway: null, env: {} });
    const task = (await worker.claim('blocked-worker', {
      workspaceId: t.workspaceId,
      discoveryId: row.id,
    }))!;
    await db
      .updateTable('brand_discovery_tasks')
      .set({ lease_expires_at: new Date(Date.now() + 400) })
      .where('id', '=', task.id)
      .execute();
    let finish: Promise<void> | undefined;
    await db.transaction().execute(async (trx) => {
      await discoveryRow(trx, t.workspaceId, row.id, true);
      finish = worker.finish(task, 'blocked-worker', null, new FetchError('site_not_found'));
      await sleep(600);
    });
    await finish;
    expect((await discoveryRow(db, t.workspaceId, row.id)).status).toBe('queued');
    expect(
      (
        await db
          .selectFrom('brand_discovery_tasks')
          .select('status')
          .where('id', '=', task.id)
          .executeTakeFirstOrThrow()
      ).status,
    ).toBe('running');
  });
  it('retries transport failures without exposing provider errors and keeps the runner for the retry', async () => {
    const t = await tenant();
    const row = await createDiscovery(db, t.workspaceId, input, randomUUID());
    const worker = new DiscoveryWorker(db, { fetcher, gateway: null, env: {} });
    const task = (await worker.claim('retry-worker', {
      workspaceId: t.workspaceId,
      discoveryId: row.id,
    }))!;
    await worker.finish(task, 'retry-worker', null, new Error('secret provider response'));
    const retry = await db
      .selectFrom('brand_discovery_tasks')
      .selectAll()
      .where('id', '=', task.id)
      .executeTakeFirstOrThrow();
    expect(retry).toMatchObject({ status: 'retry_wait', attempt_count: 1, lease_owner: null });
    const due = await worker.nextDue();
    expect(due!.getTime()).toBeLessThanOrEqual(retry.available_at.getTime());
    await db
      .updateTable('brand_discovery_tasks')
      .set({ available_at: new Date(), max_attempts: 2 })
      .where('id', '=', task.id)
      .execute();
    const target = { workspaceId: t.workspaceId, discoveryId: row.id };
    const held = (await worker.claim('interrupted', target))!;
    await withTaskCalls(task.id, () =>
      worker.finish(held, 'interrupted', null, databaseFault('57P01')),
    );
    expect((await discoveryRow(db, t.workspaceId, row.id)).status).not.toBe('failed');
    await db
      .updateTable('brand_discovery_tasks')
      .set({ available_at: new Date() })
      .where('id', '=', task.id)
      .execute();
    const final = (await worker.claim('final-worker', target))!;
    const refused = Object.assign(new Error('another secret failure'), { code: 'ECONNREFUSED' });
    await worker.finish(final, 'final-worker', null, refused);
    const failed = await discoveryRow(db, t.workspaceId, row.id);
    expect(failed.status).toBe('failed');
    expect(JSON.stringify([failed, retry])).not.toMatch(/secret/);
  });
});
