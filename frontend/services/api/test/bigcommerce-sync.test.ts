import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.ts';
import { budget, budgetUse, releaseBudget, spendBudget } from '../src/abuse/usage.ts';
import { importStore } from '../src/commerce/interactive.ts';
import { policy } from '../src/config.ts';
import { storeReadSlots } from '../src/http/interactive-slots.ts';
import { withLongRun } from '../src/http/request-life.ts';
import { heavyWorkTurns } from '../src/http/work-turns.ts';
import { integrationSecrets, integrationSettings } from '../src/integrations/config.ts';
import { freshAccessToken } from '../src/integrations/tokens.ts';
import { IntegrationWorker } from '../src/workers/integration-worker.ts';
import { STORE_HASH, STORE_TOKEN, storeApi, storeProducts } from './bigcommerce-fixtures.ts';
import {
  TEST_SESSION_COOKIE,
  sessionToken,
  testConfig,
  testDatabase,
  holdClock,
} from './support.ts';
import { VisibilityFixtures, type Tenant } from './visibility-fixtures.ts';

const config = testConfig();
const db = testDatabase(config);
const app = createApp(config, db);
const fixtures = new VisibilityFixtures(db);
let tenant: Tenant;
let products = storeProducts();
const api = storeApi({ products: () => products });

beforeAll(async () => {
  tenant = await fixtures.tenant({ websiteUrl: 'https://acme.example' });
  vi.stubGlobal('fetch', api.fetch);
});
afterEach(() => {
  products = storeProducts();
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await fixtures.cleanup();
  await db.destroy();
});

async function call(
  path: string,
  init: { method?: string; body?: unknown; as?: Tenant; userId?: string } = {},
) {
  const as = init.as ?? tenant;
  const token = await sessionToken({ sub: init.userId ?? as.userId, ver: 0 });
  const response = await app.request(path, {
    method: init.method ?? 'GET',
    headers: {
      cookie: `${TEST_SESSION_COOKIE}=${token}`,
      'x-workspace-id': as.workspaceId,
      ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const text = await response.text();
  return { status: response.status, text, body: text ? JSON.parse(text) : null };
}

const commerce = (t: Tenant, suffix: string) =>
  `/api/v1/projects/${t.projectId}/commerce/${suffix}`;

async function connect(as = tenant, token = STORE_TOKEN) {
  return call('/api/v1/integrations/bigcommerce', {
    method: 'POST',
    as,
    body: { store_hash: ` ${STORE_HASH.toUpperCase()} `, access_token: token },
  });
}

async function syncRun(connectionId: string) {
  await releaseBudget(db, 'integration_sync', tenant.workspaceId);
  const queued = await call(`/api/v1/integrations/${connectionId}/sync`, {
    method: 'POST',
    body: { project_id: tenant.projectId },
  });
  expect(queued.status).toBe(202);
  const runId: string = queued.body.sync_run_id;
  await new IntegrationWorker(
    db,
    { page: () => Promise.reject(new Error('BigCommerce runs never page metrics')) },
    integrationSettings({}),
    freshAccessToken,
    { workspaceId: tenant.workspaceId, runId },
  ).runOnce();
  return db
    .selectFrom('integration_sync_runs')
    .select(['status', 'error_code', 'available_at', 'attempt_count'])
    .where('id', '=', runId)
    .executeTakeFirstOrThrow();
}

describe('the BigCommerce store connection and catalog sync', () => {
  let connectionId: string;

  it('tests the token on connect, stores it encrypted and never returns it', async () => {
    const refused = await connect(tenant, 'wrong-token');
    expect(refused.status).toBe(422);
    expect(
      await db
        .selectFrom('integration_connections')
        .select('id')
        .where('workspace_id', '=', tenant.workspaceId)
        .execute(),
    ).toEqual([]);

    const connected = await connect();
    expect(connected.status).toBe(201);
    expect(connected.body).toMatchObject({
      provider: 'bigcommerce',
      label: 'Acme Store',
      account_ref: STORE_HASH,
      grant_status: 'connected',
    });
    connectionId = connected.body.id;
    const listed = await call('/api/v1/integrations');
    expect(listed.text).not.toContain(STORE_TOKEN);
    expect(connected.text).not.toContain(STORE_TOKEN);
    const grant = await db
      .selectFrom('integration_oauth_grants')
      .select(['access_token_encrypted', 'transport'])
      .where('workspace_id', '=', tenant.workspaceId)
      .executeTakeFirstOrThrow();
    expect(grant.transport).toBe('bigcommerce_token');
    expect(grant.access_token_encrypted).not.toContain(STORE_TOKEN);
    expect(integrationSecrets().cipher.decrypt(grant.access_token_encrypted)).toBe(STORE_TOKEN);

    const again = await connect();
    expect(again.body.id).toBe(connectionId);
    expect(
      await db
        .selectFrom('integration_connections')
        .select('id')
        .where('workspace_id', '=', tenant.workspaceId)
        .execute(),
    ).toHaveLength(1);
  });

  it('lets only credential managers connect a store', async () => {
    const memberId = await fixtures.user();
    await fixtures.member(tenant.workspaceId, memberId, 'member');
    const refused = await call('/api/v1/integrations/bigcommerce', {
      method: 'POST',
      userId: memberId,
      body: { store_hash: STORE_HASH, access_token: STORE_TOKEN },
    });
    expect(refused.status).toBe(403);
  });

  it('reads one store at a time for a workspace, within its hourly budget', async () => {
    const stage = () =>
      call(commerce(tenant, 'catalog/imports'), {
        method: 'POST',
        body: { source: 'bigcommerce', connection_id: connectionId },
      });
    const reading = Array.from({ length: 3 }, () => {
      const [workspaceId, userId] = [randomUUID(), randomUUID()];
      return storeReadSlots.acquire({ workspaceId, userId });
    });
    expect((await stage()).status).toBe(429);
    const file = await call(commerce(tenant, 'catalog/imports'), {
      method: 'POST',
      body: { source: 'csv', filename: 'one.csv', content: 'title,brand\nLamp,Acme' },
    });
    expect(file.status).toBe(201);
    for (const slot of reading) slot.release();
    const slot = storeReadSlots.acquire({ ...tenant, userId: tenant.userId });
    expect((await stage()).status).toBe(429);
    slot.release();
    holdClock();
    await spendBudget(db, budget('catalog_store_read', {}), tenant.workspaceId, { amount: 30 });
    try {
      const refused = await stage();
      expect(refused.status).toBe(429);
      expect(refused.text).toMatch(/read its stores 30 times.*Try again after \d\d:\d\d UTC/u);
    } finally {
      await releaseBudget(db, 'catalog_store_read', tenant.workspaceId);
    }
  });

  it('keeps a downloaded store until an import place is free, and gives the read back without one', async () => {
    const request = { source: 'bigcommerce', connection_id: connectionId } as const;
    const reads = () => budgetUse(db, budget('catalog_store_read', {}), tenant.workspaceId);
    const takePlace = () => {
      const work = Promise.withResolvers<void>();
      const done = heavyWorkTurns.run('another workspace', () => work.promise);
      return () => {
        work.resolve();
        return done;
      };
    };
    holdClock();
    const { used } = await reads();
    const leavePlace = takePlace();
    const waiting = importStore(db, tenant, { request, closed: new AbortController().signal });
    await vi.waitFor(() => expect(reads()).resolves.toMatchObject({ used: used + 1 }));
    await leavePlace();
    expect(await waiting).toMatchObject({ source_format: 'bigcommerce' });
    expect(await reads()).toMatchObject({ used: used + 1 });

    const leaveAgain = takePlace();
    const gone = new AbortController();
    const wait = vi.spyOn(heavyWorkTurns, 'run');
    const left = withLongRun(gone.signal, () =>
      importStore(db, tenant, { request, closed: gone.signal }),
    );
    const refused = expect(left).rejects.toMatchObject({ status: 503 });
    await vi.waitFor(() => expect(wait).toHaveBeenCalled());
    gone.abort();
    await refused;
    wait.mockRestore();
    await leaveAgain();
    expect(await reads()).toMatchObject({ used: used + 1 });
    await releaseBudget(db, 'catalog_store_read', tenant.workspaceId);
  });

  it('stops reading the store when the caller goes away', async () => {
    const request = { source: 'bigcommerce', connection_id: connectionId } as const;
    const gone = AbortSignal.abort();
    await expect(importStore(db, tenant, { request, closed: gone })).rejects.toMatchObject({
      message: expect.stringContaining('could not be reached'),
    });
    await releaseBudget(db, 'catalog_store_read', tenant.workspaceId);
  });

  it('limits store connections per workspace like connection tests', async () => {
    holdClock();
    await spendBudget(db, budget('integration_test', {}), tenant.workspaceId, { amount: 57 });
    try {
      expect((await connect()).status).toBe(429);
    } finally {
      await releaseBudget(db, 'integration_test', tenant.workspaceId);
    }
  });

  it('refuses another workspace staging from this connection', async () => {
    const other = await fixtures.tenant();
    const staged = await call(commerce(other, 'catalog/imports'), {
      method: 'POST',
      as: other,
      body: { source: 'bigcommerce', connection_id: connectionId },
    });
    expect(staged.status).toBe(404);
  });

  it('stages the full store, applies the confirmed tree and links the store to the project', async () => {
    const staged = await call(commerce(tenant, 'catalog/imports'), {
      method: 'POST',
      body: { source: 'bigcommerce', connection_id: connectionId },
    });
    expect(staged.status).toBe(201);
    expect(staged.body).toMatchObject({
      source_format: 'bigcommerce',
      source_label: STORE_HASH,
      products: 2,
      rejected: 0,
    });
    expect(staged.body.categories.map((node: { key: string }) => node.key)).toEqual([
      'footwear',
      'running',
      'sale',
    ]);
    const applied = await call(commerce(tenant, `catalog/imports/${staged.body.import_id}/apply`), {
      method: 'POST',
      body: { excluded_categories: ['sale'] },
    });
    expect(applied.body).toMatchObject({ created: 2, updated: 0, unchanged: 0, rejected: 0 });
    const synced = await call(commerce(tenant, 'catalog/store-sync'));
    expect(synced.body).toMatchObject({
      connection_id: connectionId,
      store_hash: STORE_HASH,
      sync: null,
      last_import: { created: 2 },
    });

    const second = await fixtures.project(tenant.workspaceId);
    const elsewhere = await call(`/api/v1/projects/${second}/commerce/catalog/imports`, {
      method: 'POST',
      body: { source: 'bigcommerce', connection_id: connectionId },
    });
    expect(elsewhere.status).toBe(409);
  });

  it('re-syncs on the integration queue and reports added, updated and unchanged', async () => {
    products = [
      { ...storeProducts()[0]!, calculated_price: 110, variants: [] },
      storeProducts()[1]!,
      {
        ...storeProducts()[1]!,
        id: 3,
        name: 'Hill Runner',
        sku: 'HR-1',
        gtin: '',
        custom_url: { url: '/hill/' },
      },
    ];
    const run = await syncRun(connectionId);
    expect(run).toMatchObject({ status: 'succeeded', error_code: '' });
    const read = await call(commerce(tenant, 'catalog/store-sync'));
    expect(read.body.sync).toMatchObject({ status: 'succeeded' });
    expect(read.body.last_import).toMatchObject({
      created: 1,
      updated: 1,
      unchanged: 1,
      rejected: 0,
    });
    const sale = await db
      .selectFrom('commerce_categories')
      .select('name')
      .where('workspace_id', '=', tenant.workspaceId)
      .where('project_id', '=', tenant.projectId)
      .where('normalized_name', '=', 'sale')
      .execute();
    expect(sale).toEqual([]);
  });

  it('stores an unchanged store once, and a store that changed back again', async () => {
    const changed = products;
    const stored = async () =>
      (
        await db
          .selectFrom('commerce_csv_imports')
          .select('id')
          .where('workspace_id', '=', tenant.workspaceId)
          .execute()
      ).length;
    await syncRun(connectionId);
    const before = await stored();
    expect(await syncRun(connectionId)).toMatchObject({ status: 'succeeded' });
    expect(await stored()).toBe(before);
    products = [{ ...storeProducts()[0]!, name: 'Trail Runner Two' }];
    await syncRun(connectionId);
    products = changed;
    await syncRun(connectionId);
    expect(await stored()).toBe(before + 2);
    const names = await db
      .selectFrom('commerce_products')
      .select('name')
      .where('project_id', '=', tenant.projectId)
      .where('sku', '=', 'TR-1')
      .execute();
    expect(names).toEqual([{ name: 'Trail Runner' }]);
  });

  it('adds the products of an unchanged store once the catalog has room for them', async () => {
    const limits = policy.commerce;
    const most = limits.import_catalog_products_max;
    const kept = products;
    products = [
      {
        ...storeProducts()[1]!,
        id: 9,
        name: 'Peak Runner',
        sku: 'PR-9',
        gtin: '',
        custom_url: { url: '/peak/' },
      },
    ];
    const added = async () => (await call(commerce(tenant, 'catalog/store-sync'))).body.last_import;
    try {
      limits.import_catalog_products_max = 1;
      await syncRun(connectionId);
      expect(await added()).toMatchObject({ created: 0, rejected: 1 });
      limits.import_catalog_products_max = most;
      await syncRun(connectionId);
      expect(await added()).toMatchObject({ created: 1, rejected: 0 });
    } finally {
      limits.import_catalog_products_max = most;
      products = kept;
    }
  });

  it('names the size limit when a store sync passes an import limit', async () => {
    holdClock();
    const limits = policy.commerce;
    const most = limits.import_membership_max;
    const failed = { status: 'failed', error_code: 'payload_too_large' };
    products = [{ ...storeProducts()[1]!, name: 'Road Runner Two' }];
    try {
      limits.import_membership_max = 0;
      expect(await syncRun(connectionId)).toMatchObject(failed);
      limits.import_membership_max = most;
      vi.stubEnv('ABUSE_CATALOG_IMPORT_KILOBYTES_PER_WORKSPACE_DAILY', '1');
      products = products.concat(storeProducts());
      expect(await syncRun(connectionId)).toMatchObject({
        status: 'failed',
        error_code: 'workspace_usage_limit_exceeded',
      });
    } finally {
      limits.import_membership_max = most;
      vi.unstubAllEnvs();
    }
  });

  it('says how many products a sync left without categories the project has no room for', async () => {
    const limits = policy.commerce;
    const most = limits.categories_max;
    const last = async () =>
      (await call(commerce(tenant, 'catalog/store-sync'))).body.last_import
        .products_without_categories;
    expect(await last()).toBeUndefined();
    products = storeProducts().map((row) => ({ ...row, name: `${row.name} Three` }));
    await db
      .deleteFrom('commerce_product_categories')
      .where('project_id', '=', tenant.projectId)
      .execute();
    await db.deleteFrom('commerce_categories').where('project_id', '=', tenant.projectId).execute();
    limits.categories_max = 0;
    try {
      expect(await syncRun(connectionId)).toMatchObject({ status: 'succeeded' });
      expect(await last()).toBe(2);
    } finally {
      limits.categories_max = most;
    }
  });

  it('names a store that has no products to import', async () => {
    holdClock();
    products = [];
    expect(await syncRun(connectionId)).toMatchObject({
      status: 'failed',
      error_code: 'catalog_empty',
    });
  });

  it.each([404, 410, 423])('names a store that answers %d as gone', async (status) => {
    const gone = storeApi({ reply: () => ({ status }) });
    vi.stubGlobal('fetch', gone.fetch);
    try {
      expect(await syncRun(connectionId)).toMatchObject({
        status: 'failed',
        error_code: 'store_not_found',
      });
    } finally {
      vi.stubGlobal('fetch', api.fetch);
    }
  });

  it('waits out a BigCommerce rate limit on the queue instead of failing the sync', async () => {
    const limited = storeApi({
      reply: (path) =>
        path === 'v3/catalog/products'
          ? { status: 429, headers: { 'x-rate-limit-time-reset-ms': '45000' } }
          : null,
    });
    vi.stubGlobal('fetch', limited.fetch);
    try {
      const started = Date.now();
      const run = await syncRun(connectionId);
      expect(run).toMatchObject({ status: 'retry_wait', error_code: 'provider_rate_limited' });
      expect(new Date(run.available_at).getTime() - started).toBeGreaterThanOrEqual(44_000);
    } finally {
      vi.stubGlobal('fetch', api.fetch);
    }
  });

  it('applies nothing when the worker loses its lease while fetching the store', async () => {
    await db
      .updateTable('integration_sync_runs')
      .set({ status: 'cancelled' })
      .where('connection_id', '=', connectionId)
      .where('status', '=', 'retry_wait')
      .execute();
    const appliedImports = () =>
      db
        .selectFrom('commerce_csv_imports')
        .select('id')
        .where('workspace_id', '=', tenant.workspaceId)
        .where('applied_at', 'is not', null)
        .orderBy('id')
        .execute();
    const before = await appliedImports();
    vi.stubGlobal('fetch', async (...args: Parameters<typeof fetch>) => {
      if (String(args[0]).includes('v3/catalog/products'))
        await db
          .updateTable('integration_sync_runs')
          .set({ lease_owner: 'another-worker' })
          .where('connection_id', '=', connectionId)
          .where('status', '=', 'running')
          .execute();
      return api.fetch(...args);
    });
    try {
      const run = await syncRun(connectionId);
      expect(run.status).toBe('running');
      expect(await appliedImports()).toEqual(before);
    } finally {
      vi.stubGlobal('fetch', api.fetch);
      await db
        .updateTable('integration_sync_runs')
        .set({ status: 'cancelled' })
        .where('connection_id', '=', connectionId)
        .where('status', '=', 'running')
        .execute();
    }
  });

  it('disconnects the store, stopping its project link and refusing a staged import', async () => {
    await db
      .updateTable('integration_sync_runs')
      .set({ status: 'cancelled' })
      .where('connection_id', '=', connectionId)
      .where('status', '=', 'retry_wait')
      .execute();
    products = [
      {
        ...storeProducts()[1]!,
        id: 4,
        name: 'Late Runner',
        sku: 'LR-1',
        gtin: '',
        custom_url: { url: '/late/' },
      },
    ];
    const staged = await call(commerce(tenant, 'catalog/imports'), {
      method: 'POST',
      body: { source: 'bigcommerce', connection_id: connectionId },
    });
    expect(staged.status).toBe(201);
    const removed = await call(`/api/v1/integrations/${connectionId}`, { method: 'DELETE' });
    expect(removed.status).toBeLessThan(300);
    const applied = await call(commerce(tenant, `catalog/imports/${staged.body.import_id}/apply`), {
      method: 'POST',
      body: { excluded_categories: [] },
    });
    expect(applied).toMatchObject({ status: 422, body: { error: { code: 'grant_auth_failed' } } });
    const late = await db
      .selectFrom('commerce_csv_imports')
      .select('applied_at')
      .where('id', '=', staged.body.import_id)
      .executeTakeFirstOrThrow();
    expect(late.applied_at).toBeNull();
    expect(await call(commerce(tenant, 'catalog/store-sync'))).toMatchObject({ body: null });
    const grant = await db
      .selectFrom('integration_oauth_grants')
      .select('status')
      .where('workspace_id', '=', tenant.workspaceId)
      .executeTakeFirstOrThrow();
    expect(grant.status).toBe('pending_revocation');
  });
});
