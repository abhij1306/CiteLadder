import { randomUUID } from 'node:crypto';

import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { policy } from '../src/config.ts';
import { merchantCenterPanel } from '../src/commerce/merchant-center.ts';
import { productMetrics } from '../src/commerce/products.ts';
import { IntegrationClient } from '../src/integrations/client.ts';
import { integrationSettings } from '../src/integrations/config.ts';
import { listMappings } from '../src/integrations/mappings.ts';
import { IntegrationWorker } from '../src/workers/integration-worker.ts';
import { seedIntegrationRun } from './integration-fixtures.ts';
import { Fixtures, testDatabase } from './support.ts';

const db = testDatabase();
const fixtures = new Fixtures(db);
const settings = integrationSettings({});
let ownerId: string;

beforeAll(async () => {
  ownerId = await fixtures.user();
});
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

const issue = {
  code: 'missing_gtin',
  severity: 'DISAPPROVED',
  attribute: 'gtin',
  reportingContext: 'SHOPPING_ADS',
  description: 'Missing GTIN',
  applicableCountries: ['DE', 'FR'],
};

function merchantProduct(offerId: string, title: string, issues: unknown[]) {
  return {
    name: `accounts/424242/products/en~US~${offerId}`,
    offerId,
    productAttributes: {
      title,
      brand: 'Acme',
      link: `https://shop.example/products/${offerId}`,
      price: { amountMicros: '120000000', currencyCode: 'USD' },
    },
    productStatus: {
      destinationStatuses: [
        {
          reportingContext: 'SHOPPING_ADS',
          approvedCountries: ['US'],
          disapprovedCountries: ['DE'],
        },
      ],
      itemLevelIssues: issues,
    },
  };
}

async function partialCatalogs(target: { workspaceId: string; connectionId: string }) {
  const mappings = await listMappings(db, target.workspaceId, target.connectionId);
  return mappings.map((mapping) => mapping.partial_catalog);
}

async function nextRun(runId: string, changes: { completed_at?: Date } = {}) {
  const previous = await db
    .selectFrom('integration_sync_runs')
    .selectAll()
    .where('id', '=', runId)
    .executeTakeFirstOrThrow();
  const id = randomUUID();
  await db
    .insertInto('integration_sync_runs')
    .values({
      ...previous,
      id,
      idempotency_key: id,
      resync_seq: previous.resync_seq + 1,
      ...(changes.completed_at
        ? changes
        : { status: 'queued', completed_at: null, attempt_count: 0 }),
    })
    .execute();
  return id;
}

const PAGES: Record<string, unknown> = {
  '': { products: [merchantProduct('road', 'Acme Road Runner', [issue])], nextPageToken: 'p2' },
  p2: { products: [merchantProduct('trail', 'Acme Trail Climber', [])] },
};

function merchantClient(requested: string[], failOnce: Set<string>) {
  return new IntegrationClient(
    {},
    {
      fetch: async (input) => {
        const url = new URL(String(input));
        const token = url.searchParams.get('pageToken') ?? '';
        requested.push(`${url.pathname}?${token}`);
        if (failOnce.delete(token)) return new Response('{}', { status: 503 });
        return new Response(JSON.stringify(PAGES[token]), { status: 200 });
      },
      sleep: async () => {},
    },
  );
}

const worker = (client: IntegrationClient, run: { workspaceId: string; runId: string }) =>
  new IntegrationWorker(db, client, settings, async () => 'recorded-token', run);

const products = (
  scope: { workspaceId: string; projectId: string },
  issues: 'with_issues' | null,
) =>
  productMetrics(db, scope, {
    source: 'catalog',
    category: null,
    windowDays: policy.commerce.products.window_days[0]!,
    engine: null,
    promptSet: null,
    q: null,
    issues,
    sort: 'name',
    cursor: null,
    limit: 50,
  });

describe('Merchant Center sync', () => {
  it('resumes paging, imports the catalog and keeps per-country issues as evidence', async () => {
    const seeded = await seedIntegrationRun({ db, fixtures, ownerId, provider: 'merchant_center' });
    const scope = { workspaceId: seeded.workspaceId, projectId: seeded.projectId };
    const requested: string[] = [];
    const client = merchantClient(requested, new Set(['p2']));

    await worker(client, seeded).runOnce();
    const halfway = await db
      .selectFrom('integration_sync_runs')
      .select('status')
      .where('id', '=', seeded.runId)
      .executeTakeFirstOrThrow();
    expect(halfway.status).toBe('retry_wait');
    await db
      .updateTable('integration_sync_runs')
      .set({ available_at: new Date() })
      .where('id', '=', seeded.runId)
      .execute();
    await worker(client, seeded).runOnce();

    expect(requested).toEqual([
      '/products/v1/accounts/424242/products?',
      '/products/v1/accounts/424242/products?p2',
      '/products/v1/accounts/424242/products?p2',
    ]);
    const run = await db
      .selectFrom('integration_sync_runs')
      .select('status')
      .where('id', '=', seeded.runId)
      .executeTakeFirstOrThrow();
    expect(run.status).toBe('succeeded');

    const page = await products(scope, null);
    expect(page.items.map((row) => [row.name, row.merchant_issues])).toEqual([
      ['Acme Road Runner', 1],
      ['Acme Trail Climber', 0],
    ]);
    const withIssues = await products(scope, 'with_issues');
    expect(withIssues.items.map((row) => row.name)).toEqual(['Acme Road Runner']);

    const road = page.items[0]!.holder_id;
    expect(await merchantCenterPanel(db, scope, road)).toMatchObject({
      kind: 'listed',
      account_ref: '424242',
      offers: [
        {
          offer_id: 'road',
          destinations: [
            {
              reporting_context: 'SHOPPING_ADS',
              approved: ['US'],
              pending: [],
              disapproved: ['DE'],
            },
          ],
          issues: [
            {
              code: 'missing_gtin',
              severity: 'disapproved',
              attribute: 'gtin',
              countries: ['DE', 'FR'],
            },
          ],
        },
      ],
    });
    const statuses = await db
      .selectFrom('merchant_center_product_statuses as s')
      .innerJoin('integration_import_artifacts as a', 'a.id', 's.source_artifact_id')
      .select(['s.offer_id', 'a.sync_run_id'])
      .where('s.workspace_id', '=', seeded.workspaceId)
      .orderBy('s.offer_id')
      .execute();
    expect(statuses).toEqual([
      { offer_id: 'road', sync_run_id: seeded.runId },
      { offer_id: 'trail', sync_run_id: seeded.runId },
    ]);

    await nextRun(seeded.runId, { completed_at: new Date(Date.now() + 60_000) });
    expect(await merchantCenterPanel(db, scope, road)).toMatchObject({ kind: 'not_listed' });
    expect((await products(scope, null)).items.map((row) => row.merchant_issues)).toEqual([
      null,
      null,
    ]);
  });

  it('keeps another project and an unsynced product apart from synced statuses', async () => {
    const seeded = await seedIntegrationRun({ db, fixtures, ownerId, provider: 'merchant_center' });
    const other = await seedIntegrationRun({ db, fixtures, ownerId, provider: 'merchant_center' });
    const otherScope = { workspaceId: other.workspaceId, projectId: other.projectId };
    expect(await products(otherScope, null)).toMatchObject({ items: [] });
    await worker(merchantClient([], new Set()), seeded).runOnce();
    const scope = { workspaceId: seeded.workspaceId, projectId: seeded.projectId };
    const [road] = (await products(scope, null)).items;
    expect(await merchantCenterPanel(db, otherScope, road!.holder_id)).toEqual({
      kind: 'not_synced',
    });
  });

  it.each(['max_run_bytes', 'max_catalog_bytes'] as const)(
    'imports the pages up to %s and leaves later products unknown, not unlisted',
    async (bound) => {
      const limits = policy.commerce.catalog_sources.merchant_center;
      const original = limits[bound];
      const seeded = await seedIntegrationRun({
        db,
        fixtures,
        ownerId,
        provider: 'merchant_center',
      });
      await worker(merchantClient([], new Set()), seeded).runOnce();
      expect(await partialCatalogs(seeded)).toEqual([null]);
      const trail = (await products(seeded, null)).items[1]!;
      const requested: string[] = [];
      const runId = await nextRun(seeded.runId);
      limits[bound] = 200;
      try {
        await worker(merchantClient(requested, new Set()), {
          workspaceId: seeded.workspaceId,
          runId,
        }).runOnce();
      } finally {
        limits[bound] = original;
      }
      expect(await partialCatalogs(seeded)).toEqual([{ products_read: 1 }]);
      expect(requested).toEqual(['/products/v1/accounts/424242/products?']);
      const page = await db
        .selectFrom('integration_import_artifacts')
        .select(sql<string>`extract_metadata->>'capped'`.as('capped'))
        .where('sync_run_id', '=', runId)
        .execute();
      expect(page).toEqual([{ capped: 'true' }]);
      const listed = (await products(seeded, null)).items;
      expect(listed.map((row) => [row.name, row.merchant_issues])).toEqual([
        ['Acme Road Runner', 1],
        ['Acme Trail Climber', null],
      ]);
      expect(await merchantCenterPanel(db, seeded, listed[0]!.holder_id)).toMatchObject({
        kind: 'listed',
      });
      expect(await merchantCenterPanel(db, seeded, trail.holder_id)).toEqual({
        kind: 'not_synced',
      });
    },
  );

  it('reports the products a full catalog did not take until a sync adds them', async () => {
    const limits = policy.commerce;
    const most = limits.import_catalog_products_max;
    const seeded = await seedIntegrationRun({ db, fixtures, ownerId, provider: 'merchant_center' });
    const sync = async (runId: string) => {
      await worker(merchantClient([], new Set()), { ...seeded, runId }).runOnce();
      const [mapping] = await listMappings(db, seeded.workspaceId, seeded.connectionId);
      return mapping!.catalog_full;
    };
    try {
      limits.import_catalog_products_max = 1;
      expect(await sync(seeded.runId)).toEqual({ products_not_added: 1 });
    } finally {
      limits.import_catalog_products_max = most;
    }
    expect(await sync(await nextRun(seeded.runId))).toBeNull();
    expect(await products(seeded, null)).toMatchObject({ total: 2 });
  });

  it('applies earlier feed content again after a different sync', async () => {
    const seeded = await seedIntegrationRun({ db, fixtures, ownerId, provider: 'merchant_center' });
    const original = PAGES.p2;
    const sync = async (runId: string, title: string) => {
      PAGES.p2 = { products: [merchantProduct('trail', title, [])] };
      await worker(merchantClient([], new Set()), { ...seeded, runId }).runOnce();
      return (await products(seeded, null)).items.map((item) => item.name);
    };
    try {
      await sync(seeded.runId, 'Trail One');
      expect(await sync(await nextRun(seeded.runId), 'Trail Two')).toContain('Trail Two');
      const latest = await db
        .selectFrom('integration_sync_runs')
        .select('id')
        .where('connection_id', '=', seeded.connectionId)
        .orderBy('resync_seq', 'desc')
        .executeTakeFirstOrThrow();
      expect(await sync(await nextRun(latest.id), 'Trail One')).toContain('Trail One');
    } finally {
      PAGES.p2 = original;
    }
  });

  it('names the sync in progress of a property over a later finished one, and not a history import', async () => {
    const seeded = await seedIntegrationRun({ db, fixtures, ownerId, provider: 'merchant_center' });
    const latest = async () => {
      const [mapping] = await listMappings(db, seeded.workspaceId, seeded.connectionId);
      return mapping!.latest_sync;
    };
    const change = (id: string, changes: Record<string, unknown>) =>
      db.updateTable('integration_sync_runs').set(changes).where('id', '=', id).execute();
    await change(seeded.runId, { status: 'failed' });
    const later = await nextRun(seeded.runId, { completed_at: new Date() });
    await change(seeded.runId, { status: 'queued' });
    expect(await latest()).toEqual({ id: seeded.runId, status: 'queued' });
    await change(seeded.runId, { status: 'succeeded' });
    expect(await latest()).toEqual({ id: later, status: 'failed' });
    await change(later, { sync_kind: 'backfill' });
    expect(await latest()).toEqual({ id: seeded.runId, status: 'succeeded' });
  });

  it('fails a run whose account the grant cannot read without retrying', async () => {
    const seeded = await seedIntegrationRun({ db, fixtures, ownerId, provider: 'merchant_center' });
    const denied = new IntegrationClient(
      {},
      { fetch: async () => new Response('{}', { status: 403 }), sleep: async () => {} },
    );
    await worker(denied, seeded).runOnce();
    expect(
      await db
        .selectFrom('integration_sync_runs')
        .select(['status', 'error_code'])
        .where('id', '=', seeded.runId)
        .executeTakeFirstOrThrow(),
    ).toEqual({ status: 'failed', error_code: 'property_not_accessible' });
  });
});
