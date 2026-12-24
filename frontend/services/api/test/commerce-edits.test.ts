import { freezeRevision } from './commerce-support.ts';
import { randomUUID } from 'node:crypto';
import type {
  CatalogImport,
  CatalogImportStage,
  CommerceCatalog,
  CommerceProduct,
  CommerceProductDetail,
  CommerceProductPage,
} from '@citeladder/contracts/commerce-suite';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { matchingCatalog } from '../src/commerce/catalog-revisions.ts';
import { createApp } from '../src/app.ts';
import { policy } from '../src/config.ts';
import { productRow } from '../src/opportunities/product-metric-rules.ts';
import { TEST_SESSION_COOKIE, sessionToken, testConfig, testDatabase } from './support.ts';
import { VisibilityFixtures, type Tenant } from './visibility-fixtures.ts';

const db = testDatabase();
const fixtures = new VisibilityFixtures(db);
const config = testConfig();
const app = createApp(config, db);
let t: Tenant;
beforeEach(async () => {
  t = await fixtures.tenant();
});
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

async function call<T>(
  path: string,
  options: { method?: string; body?: unknown; tenant?: Tenant } = {},
) {
  const tenant = options.tenant ?? t;
  const token = await sessionToken({ sub: tenant.userId, ver: 0 });
  const response = await app.request(`/api/v1/projects/${tenant.projectId}/commerce${path}`, {
    method: options.method ?? 'GET',
    headers: {
      'x-workspace-id': tenant.workspaceId,
      cookie: `${TEST_SESSION_COOKIE}=${token}`,
      'content-type': 'application/json',
    },
    ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
  });
  return { status: response.status, body: (await response.json()) as T };
}

async function importCsv(content: string, tenant?: Tenant) {
  const staged = await call<CatalogImportStage>('/catalog/imports', {
    method: 'POST',
    body: { source: 'csv', content, filename: 'catalog.csv' },
    tenant,
  });
  expect(staged.status).toBe(201);
  return call<CatalogImport>(`/catalog/imports/${staged.body.import_id}/apply`, {
    method: 'POST',
    body: { excluded_categories: [] },
    tenant,
  });
}
const edit = (id: string, body: unknown, tenant?: Tenant) =>
  call<CommerceProduct>(`/products/${id}`, { method: 'PATCH', body, tenant });
const lifecycle = (id: string, state: string, tenant?: Tenant) =>
  call<CommerceProduct>(`/products/${id}/lifecycle`, {
    method: 'PUT',
    body: { lifecycle_state: state },
    tenant,
  });

const ONE =
  'link,title,price,sku,category,brand\nhttps://shop.example/products/one,"One, large",19.25,A1,Tools,Acme\n';

async function importedProduct(tenant?: Tenant) {
  const imported = await importCsv(ONE, tenant);
  return imported.body.row_outcomes[0]!.product_id!;
}

async function stored(id: string) {
  return db
    .selectFrom('commerce_products')
    .select(['name', 'brand', 'price', 'sku', 'canonical_url', 'lifecycle_state'])
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
}

async function categoryNames(id: string) {
  const detail = await call<CommerceProductDetail>(`/products/${id}`);
  return detail.body.product.catalog?.categories;
}

describe('product edits', () => {
  it('refuses a new category of an edit in a project that holds as many as it can', async () => {
    const id = await importedProduct();
    const most = policy.commerce.categories_max;
    policy.commerce.categories_max = 1;
    try {
      expect((await edit(id, { categories: ['Tools', 'Garden'] })).status).toBe(422);
      expect((await edit(id, { categories: ['Tools'] })).status).toBe(200);
    } finally {
      policy.commerce.categories_max = most;
    }
  });
  it('wins over CSV until a later import changes the field, appending edit observations', async () => {
    const id = await importedProduct();
    const edited = await edit(id, {
      name: 'Edited',
      price: 21,
      categories: ['Gear'],
      image_url: 'https://cdn.example/one.png',
    });
    expect(edited.status).toBe(200);
    expect(edited.body).toMatchObject({ id, name: 'Edited' });

    const repeat = await importCsv(
      'link,title,price,sku,category,brand,gtin\nhttps://shop.example/products/one,"One, large",19.25,A1,Tools,Acme,0123456789012\n',
    );
    expect(repeat.status).toBe(200);
    expect(await stored(id)).toMatchObject({ name: 'Edited', price: '21.00', brand: 'Acme' });
    expect(await categoryNames(id)).toEqual(['Gear']);

    await importCsv('sku,title,brand,price,category\nA1,Renamed,Acme,19.25,Outdoor\n');
    expect(await stored(id)).toMatchObject({ name: 'Renamed', price: '21.00' });
    expect(await categoryNames(id)).toEqual(['Outdoor']);

    const detail = await call<CommerceProductDetail>(`/products/${id}`);
    expect(detail.body.product).toMatchObject({
      name: 'Renamed',
      image_url: 'https://cdn.example/one.png',
      catalog: {
        lifecycle_state: 'active',
        price: 21,
        sku: 'A1',
        image_url: 'https://cdn.example/one.png',
      },
    });

    const observations = await db
      .selectFrom('commerce_product_observations')
      .select(['source_kind', 'edit_version'])
      .where('product_id', '=', id)
      .orderBy('created_at')
      .execute();
    expect(observations.map((row) => row.source_kind)).toEqual(['csv', 'edit', 'csv', 'csv']);
    expect(observations[1]!.edit_version).toBe('commerce-product-edit-1');
    const revisions = () =>
      db
        .selectFrom('commerce_catalog_revisions')
        .select('revision_number')
        .where('project_id', '=', t.projectId)
        .execute();
    expect(await revisions()).toEqual([]);
    await freezeRevision(db, { workspaceId: t.workspaceId, projectId: t.projectId });
    await freezeRevision(db, { workspaceId: t.workspaceId, projectId: t.projectId });
    expect(await revisions()).toEqual([{ revision_number: 1 }]);
  });

  it('asks for an Opportunity refresh after an import and after an edit that keeps the matching identity', async () => {
    const refreshes = () =>
      db
        .selectFrom('analytics_tasks')
        .select('payload')
        .where('workspace_id', '=', t.workspaceId)
        .where('task_kind', '=', 'opportunity_refresh')
        .where('status', '=', 'queued')
        .execute();
    const imported = await importCsv(ONE);
    const id = imported.body.row_outcomes[0]!.product_id!;
    expect((await refreshes()).map((row) => row.payload)).toEqual([
      { trigger_kind: 'commerce_catalog_import', trigger_id: imported.body.import_id },
    ]);
    await db
      .deleteFrom('analytics_tasks')
      .where('workspace_id', '=', t.workspaceId)
      .where('task_kind', '=', 'opportunity_refresh')
      .execute();
    expect((await edit(id, { description: 'Waterproof trail shoe' })).status).toBe(200);
    const [edited] = await db
      .selectFrom('commerce_product_observations')
      .select('id')
      .where('product_id', '=', id)
      .where('source_kind', '=', 'edit')
      .execute();
    expect((await refreshes()).map((row) => row.payload)).toEqual([
      { trigger_kind: 'commerce_catalog_edit', trigger_id: edited!.id },
    ]);
  });

  it('matches a re-import of the URL an edit replaced to the edited product', async () => {
    const first = await importCsv('link,title,brand\nhttps://shop.example/old,Old,Acme\n');
    const id = first.body.row_outcomes[0]!.product_id!;
    expect((await edit(id, { canonical_url: 'https://shop.example/new' })).status).toBe(200);

    const repeat = await importCsv('title,brand,link\nOld,Acme,https://shop.example/old\n');
    expect(repeat.body.row_outcomes).toEqual([
      { row_number: 2, status: 'unchanged', product_id: id, error_code: '', detail: '' },
    ]);
    expect(await stored(id)).toMatchObject({ canonical_url: 'https://shop.example/new' });
    const catalog = await call<CommerceCatalog>('/catalog');
    expect(catalog.body.products.map((row) => row.id)).toEqual([id]);
  });

  it('clears identifiers, refuses another product identity and invalid values', async () => {
    await importCsv(
      'link,title,sku,brand\nhttps://shop.example/a,A,A1,Acme\nhttps://shop.example/b,B,B1,Acme\n',
    );
    const catalog = await call<CommerceCatalog>('/catalog');
    const [a, b] = catalog.body.products;
    expect((await edit(a!.id, { sku: '' })).status).toBe(200);
    expect((await stored(a!.id)).sku).toBeNull();
    expect((await edit(a!.id, { sku: 'B1' })).status).toBe(409);
    expect((await edit(a!.id, { canonical_url: b!.canonical_url })).status).toBe(409);
    const image = (url: string) => ({ image_url: url });
    for (const body of [
      {},
      { name: '' },
      { currency: 'dollars' },
      { price: -1 },
      image('data:image/png;base64,AAAA'),
      image(`https://cdn.example/${'a'.repeat(2048)}`),
    ])
      expect((await edit(a!.id, body)).status).toBe(422);
    expect(await stored(a!.id)).toMatchObject({
      name: 'A',
      canonical_url: 'https://shop.example/a',
    });
  });
});

describe('archive and restore', () => {
  it('moves a product out of the catalog, matching identity and table, keeping its page', async () => {
    const imported = await importCsv(
      'link,title,category,brand\nhttps://shop.example/a,Ash,Wood,Acme\nhttps://shop.example/b,Birch,Wood,Acme\n',
    );
    const [ash] = imported.body.row_outcomes.map((row) => row.product_id!);
    const archived = await lifecycle(ash!, 'archived');
    expect(archived.status).toBe(200);
    expect((await stored(ash!)).lifecycle_state).toBe('archived');

    const catalog = await call<CommerceCatalog>('/catalog');
    expect(catalog.body.products.map((row) => row.name)).toEqual(['Birch']);
    expect([catalog.body.product_total, catalog.body.archived_total]).toEqual([1, 1]);
    expect(catalog.body.categories.map((row) => [row.name, row.product_count])).toEqual([
      ['Wood', 1],
    ]);
    const listed = async (source: string) =>
      (await call<CommerceProductPage>(`/products?source=${source}`)).body.items.map(
        (row) => row.name,
      );
    expect(await listed('catalog')).toEqual(['Birch']);
    expect(await listed('all')).toEqual(['Birch']);
    expect(await listed('archived')).toEqual(['Ash']);
    const page = await call<CommerceProductDetail>(`/products/${ash}`);
    expect(page.status).toBe(200);
    expect(page.body.product.catalog?.lifecycle_state).toBe('archived');

    const matched = async () => {
      await freezeRevision(db, { workspaceId: t.workspaceId, projectId: t.projectId });
      const revision = await db
        .selectFrom('commerce_catalog_revisions')
        .select('id')
        .where('project_id', '=', t.projectId)
        .orderBy('revision_number', 'desc')
        .executeTakeFirstOrThrow();
      const scope = { workspaceId: t.workspaceId, projectId: t.projectId };
      const catalog = await matchingCatalog(db, scope, revision.id);
      return catalog?.products.map((row) => row.name).sort();
    };
    expect(await matched()).toEqual(['Birch']);
    const discover = await call('/competitors/discover', {
      method: 'POST',
      body: { targets: [{ kind: 'product', id: ash }] },
    });
    expect(discover.status).toBe(404);
    const actionRow = async () =>
      (
        await productRow(
          db,
          { workspaceId: t.workspaceId, projectId: t.projectId },
          { windowDays: 30, engine: null, promptSet: null },
          ash!,
        )
      )?.row.name;
    expect(await actionRow()).toBeUndefined();

    expect((await lifecycle(ash!, 'active')).status).toBe(200);
    expect(await listed('catalog')).toEqual(['Ash', 'Birch']);
    expect(await listed('archived')).toEqual([]);
    expect(await matched()).toEqual(['Ash', 'Birch']);
    expect(await actionRow()).toBe('Ash');
    const id = ash!;
    const kinds = await db
      .selectFrom('commerce_product_observations')
      .select('observed_fields')
      .where('product_id', '=', id)
      .where('source_kind', '=', 'edit')
      .orderBy('created_at')
      .execute();
    expect(kinds.map((row) => row.observed_fields)).toEqual([
      { lifecycle_state: 'archived' },
      { lifecycle_state: 'active' },
    ]);
  });
});

describe('add to tracking', () => {
  it('approves an AI-observed competitor, which the table then lists as approved', async () => {
    const id = await importedProduct();
    const [candidateId, ownId] = [randomUUID(), randomUUID()];
    const { brand_name: own } = await db
      .selectFrom('projects')
      .select('brand_name')
      .where('id', '=', t.projectId)
      .executeTakeFirstOrThrow();
    await db
      .insertInto('commerce_competitor_candidates')
      .values(
        [
          { candidate: candidateId, brand: 'Rival' },
          { candidate: ownId, brand: ` ${own.toUpperCase()}` },
        ].map(({ candidate, brand }) => ({
          id: candidate,
          workspace_id: t.workspaceId,
          project_id: t.projectId,
          target_kind: 'product',
          target_id: id,
          canonical_url: `https://rival.example/products/${candidate}`,
          product_name: 'Rival',
          brand_name: brand,
          evidence: '{}',
          source_kind: 'ai_observed',
          state: 'pending',
          created_at: new Date(),
        })),
      )
      .execute();
    const kind = async (holder = candidateId) =>
      (await call<CommerceProductPage>('/products?source=all')).body.items.find(
        (row) => row.holder_id === holder,
      )?.kind;
    expect(await kind()).toBe('ai_observed_competitor');
    expect(await kind(ownId)).toBeUndefined();
    const approved = await call(`/competitors/${candidateId}`, {
      method: 'PATCH',
      body: { decision: 'approved' },
    });
    expect(approved.status).toBe(200);
    expect(await kind()).toBe('approved_competitor');
  });
});

describe('workspace isolation', () => {
  it("never edits or archives another workspace's product", async () => {
    const other = await fixtures.tenant();
    const theirs = await importedProduct(other);
    expect((await edit(theirs, { name: 'Taken' })).status).toBe(404);
    expect((await lifecycle(theirs, 'archived')).status).toBe(404);
    expect((await call(`/products/${theirs}`)).status).toBe(404);
    expect(await stored(theirs)).toMatchObject({ name: 'One, large', lifecycle_state: 'active' });
    expect(
      await db
        .selectFrom('commerce_product_observations')
        .select('source_kind')
        .where('product_id', '=', theirs)
        .execute(),
    ).toEqual([{ source_kind: 'csv' }]);
  });
});
