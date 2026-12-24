import { randomUUID } from 'node:crypto';

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { createApp } from '../src/app.ts';
import { interactiveCapacity } from '../src/config/execution.ts';
import { interactiveSlots } from '../src/http/interactive-slots.ts';
import { purgeApiIdempotency } from '../src/public-api/idempotency.ts';
import { auditTenant } from './audit-fixtures.ts';
import { importCatalog } from './commerce-support.ts';
import { controlHarness } from './site-health-control-support.ts';
import { sessionToken, TEST_SESSION_COOKIE, testConfig, testDatabase } from './support.ts';
import type { Tenant } from './visibility-fixtures.ts';

const config = testConfig();
const db = testDatabase(config);
const app = createApp(config, db);
const harness = controlHarness(db);
const { fixtures, allow } = harness;
let held: { release: () => void }[] = [];

beforeEach(() => {
  vi.stubEnv('DEFAULT_AGENT_MODEL', 'claude-haiku-5-5');
  vi.stubEnv('KEENABLE_API_KEY', 'test-only');
  held = Array.from({ length: interactiveCapacity.slots }, () =>
    interactiveSlots.acquire({ workspaceId: randomUUID(), userId: randomUUID() }),
  );
});
afterEach(() => {
  for (const slot of held) slot.release();
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await harness.cleanup();
  await db.destroy();
});

type Start = { path: string; body?: unknown };

async function send(tenant: Tenant, start: Start, key?: string) {
  const response = await app.request(`/api/v1${start.path}`, {
    method: 'POST',
    headers: {
      cookie: `${TEST_SESSION_COOKIE}=${await sessionToken({ sub: tenant.userId, ver: 0 })}`,
      'x-workspace-id': tenant.workspaceId,
      'content-type': 'application/json',
      ...(key === undefined ? {} : { 'Idempotency-Key': key }),
    },
    ...(start.body === undefined ? {} : { body: JSON.stringify(start.body) }),
  });
  const body: unknown = await response.json();
  return { status: response.status, body };
}

const savedStarts = (tenant: Tenant) =>
  db
    .selectFrom('api_idempotency')
    .select(['user_id', 'api_key_id', 'response_body'])
    .where('workspace_id', '=', tenant.workspaceId)
    .execute();

const rowsOf = async (table: 'audits' | 'site_crawls' | 'analytics_tasks', tenant: Tenant) => {
  const rows = await db
    .selectFrom(table)
    .select('id')
    .where('workspace_id', '=', tenant.workspaceId)
    .execute();
  return rows.map((row) => row.id);
};

async function colleagueOf(tenant: Tenant) {
  const userId = await fixtures.user();
  await db
    .insertInto('workspace_members')
    .values({
      id: randomUUID(),
      workspace_id: tenant.workspaceId,
      user_id: userId,
      role: 'member',
      created_at: new Date(),
      updated_at: new Date(),
    })
    .execute();
  return userId;
}

async function auditStart() {
  const tenant = await auditTenant(db, fixtures);
  const start = {
    path: '/audits',
    body: { project_id: tenant.projectId, prompt_set_id: tenant.setId, engines: ['chatgpt'] },
  };
  return { tenant, start };
}

const ONE_ID = z.array(z.object({ id: z.uuid() })).length(1);
const auditIdOf = (body: unknown) => ONE_ID.parse(body)[0]!.id;

describe('a start pressed again after a lost answer', () => {
  it('returns the run it started, also when both requests arrive at once', async () => {
    const { tenant, start } = await auditStart();
    const key = randomUUID();
    const both = await Promise.all([send(tenant, start, key), send(tenant, start, key)]);
    const later = await send(tenant, start, key);
    expect([...both, later].map((answer) => answer.status)).toEqual([201, 201, 201]);
    const runs = await rowsOf('audits', tenant);
    expect(runs).toHaveLength(1);
    expect([...both, later].map((answer) => auditIdOf(answer.body))).toEqual([
      runs[0],
      runs[0],
      runs[0],
    ]);
    expect(await savedStarts(tenant)).toEqual([
      { user_id: tenant.userId, api_key_id: null, response_body: { ids: runs } },
    ]);
  });

  it('starts another run for a new key, and for each request without one', async () => {
    const { tenant, start } = await auditStart();
    for (const key of [randomUUID(), randomUUID()])
      expect((await send(tenant, start, key)).status).toBe(201); // NOSONAR
    expect(await rowsOf('audits', tenant)).toHaveLength(2);
    const old = await auditStart();
    for (const answer of [await send(old.tenant, old.start), await send(old.tenant, old.start)])
      expect(answer.status).toBe(201);
    expect(await rowsOf('audits', old.tenant)).toHaveLength(2);
    expect(await savedStarts(old.tenant)).toEqual([]);
  });

  it('refuses the key for changed settings, for another kind of start, and when too long', async () => {
    const { tenant, start } = await auditStart();
    const key = randomUUID();
    await send(tenant, start, key);
    const changed = { path: start.path, body: { ...start.body, repetitions: 2 } };
    const crawl = { path: '/site-crawls', body: { project_id: tenant.projectId } };
    for (const other of [changed, crawl])
      expect(await send(tenant, other, key)).toMatchObject({
        // NOSONAR
        status: 409,
        body: { error: { code: 'idempotency_conflict' } },
      });
    expect((await send(tenant, start, 'k'.repeat(300))).status).toBe(422);
    expect(await rowsOf('audits', tenant)).toHaveLength(1);
    expect(await rowsOf('site_crawls', tenant)).toEqual([]);
  });

  it('frees the key of a refused start, so that the same press can succeed later', async () => {
    const { tenant, start } = await auditStart();
    const key = randomUUID();
    const refused = { path: start.path, body: { ...start.body, prompt_set_id: randomUUID() } };
    expect((await send(tenant, refused, key)).status).toBe(400);
    expect(await savedStarts(tenant)).toEqual([]);
    expect((await send(tenant, start, key)).status).toBe(201);
  });

  it('keeps the keys of two members apart', async () => {
    const { tenant, start } = await auditStart();
    const colleague = { ...tenant, userId: await colleagueOf(tenant) };
    const key = randomUUID();
    const mine = await send(tenant, start, key);
    const theirs = await send(colleague, start, key);
    expect(new Set([mine, theirs].map((answer) => auditIdOf(answer.body))).size).toBe(2);
  });

  it('drops the keys of a removed member, and expired keys with the public ones', async () => {
    const { tenant, start } = await auditStart();
    await send(tenant, start, randomUUID());
    await purgeApiIdempotency(db, new Date());
    expect(await savedStarts(tenant)).toHaveLength(1);
    await purgeApiIdempotency(db, new Date(Date.now() + 25 * 3_600_000));
    expect(await savedStarts(tenant)).toEqual([]);

    const userId = await colleagueOf(tenant);
    await send({ ...tenant, userId }, start, randomUUID());
    expect(await savedStarts(tenant)).toHaveLength(1);
    await db
      .deleteFrom('workspace_members')
      .where('workspace_id', '=', tenant.workspaceId)
      .where('user_id', '=', userId)
      .execute();
    expect(await savedStarts(tenant)).toEqual([]);
  });
});

async function crawlStart() {
  const tenant = await fixtures.tenant();
  allow(tenant, 5);
  return { tenant, start: { path: '/site-crawls', body: { project_id: tenant.projectId } } };
}

async function pageRerunStart() {
  const tenant = await fixtures.crawl();
  allow(tenant, 5);
  const page = await fixtures.page(tenant, '/a', {}, { observed: true });
  await fixtures.monitor(tenant, [page.id]);
  return {
    tenant,
    start: { path: `/site-crawls/${tenant.crawlId}/pages/${page.id}/rerun` },
  };
}

async function discoveryStart() {
  const tenant = await fixtures.tenant();
  await importCatalog(
    db,
    tenant,
    'link,title,price,brand\nhttps://owned.example/products/tool,Kitchen tool,40,Acme\n',
  );
  await db.deleteFrom('analytics_tasks').where('workspace_id', '=', tenant.workspaceId).execute();
  const product = await db
    .selectFrom('commerce_products')
    .select('id')
    .where('project_id', '=', tenant.projectId)
    .executeTakeFirstOrThrow();
  return {
    tenant,
    start: {
      path: `/projects/${tenant.projectId}/commerce/competitors/discover`,
      body: { targets: [{ kind: 'product', id: product.id }] },
    },
  };
}

const eachStart = describe.each([
  { name: 'a run', seed: auditStart, table: 'audits', started: 1 },
  { name: 'a crawl', seed: crawlStart, table: 'site_crawls', started: 1 },
  { name: 'a page checked again', seed: pageRerunStart, table: 'site_crawls', started: 2 },
  { name: 'a competitor search', seed: discoveryStart, table: 'analytics_tasks', started: 1 },
] as const);

eachStart('$name', ({ seed, table, started }) => {
  it('counts once', async () => {
    const { tenant, start } = await seed();
    const key = randomUUID();
    const first = await send(tenant, start, key);
    expect([201, 202], JSON.stringify(first.body)).toContain(first.status);
    const again = await send(tenant, start, key);
    expect(again).toEqual(first);
    expect(await rowsOf(table, tenant)).toHaveLength(started);
  });

  it('answers 404 once its project is deleted', async () => {
    const { tenant, start } = await seed();
    const key = randomUUID();
    expect([201, 202]).toContain((await send(tenant, start, key)).status);
    await db
      .updateTable('projects')
      .set({ deletion_requested_at: new Date() })
      .where('id', '=', tenant.projectId)
      .execute();
    const again = await send(tenant, start, key);
    expect(again.status, JSON.stringify(again.body)).toBe(404);
  });
});
