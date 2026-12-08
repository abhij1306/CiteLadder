import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { policy } from '../src/config.ts';
import { merchantCenterPanel } from '../src/commerce/merchant-center.ts';
import { productMetrics } from '../src/commerce/products.ts';
import { IntegrationClient } from '../src/integrations/client.ts';
import { integrationSettings } from '../src/integrations/config.ts';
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

    const synced = await db
      .selectFrom('integration_sync_runs')
      .selectAll()
      .where('id', '=', seeded.runId)
      .executeTakeFirstOrThrow();
    await db
      .insertInto('integration_sync_runs')
      .values({
        ...synced,
        id: randomUUID(),
        idempotency_key: randomUUID(),
        resync_seq: synced.resync_seq + 1,
        completed_at: new Date(synced.completed_at!.getTime() + 60_000),
      })
      .execute();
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
    await expect(
      db
        .updateTable('merchant_center_product_statuses')
        .set({ issue_count: 0, issues: '[]' })
        .where('workspace_id', '=', seeded.workspaceId)
        .execute(),
    ).rejects.toThrow();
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
