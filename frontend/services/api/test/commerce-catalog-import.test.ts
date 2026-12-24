import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { sql } from 'kysely';

import { policy } from '../src/config.ts';
import { newProduct, writeCatalog } from '../src/commerce/catalog-store.ts';
import { setProductLifecycle } from '../src/commerce/edits.ts';
import { applyCatalogImport } from '../src/commerce/bigcommerce-sync.ts';
import { stageImport } from '../src/commerce/import.ts';
import { productMetrics } from '../src/commerce/products.ts';
import { catalog } from '../src/commerce/reads.ts';
import { shelfPolicy } from '../src/commerce/shelf-parsing.ts';
import { whileComputeIsBusy } from './busy-compute.ts';
import {
  applyStaged,
  freezeRevision,
  importCatalog,
  catalogFile,
  scopeOf,
  storedCatalog,
} from './commerce-support.ts';
import { testDatabase, holdClock } from './support.ts';
import { VisibilityFixtures, type Tenant } from './visibility-fixtures.ts';

const db = testDatabase();
const fixtures = new VisibilityFixtures(db);
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

const { categoryTree, products } = storedCatalog(db);
const TEMPLATE = catalogFile('template.csv');

describe('the category review step', () => {
  it('shows the proposed tree before any product goes live, then writes the confirmed tree', async () => {
    const t = await fixtures.tenant();
    const scope = scopeOf(t);
    const staged = await stageImport(db, scope, {
      format: 'csv',
      content: TEMPLATE,
      label: 'catalog.csv',
    });
    expect(staged).toMatchObject({
      source_format: 'csv',
      source_label: 'catalog.csv',
      products: 2,
      rejected: 2,
      result: null,
    });
    expect(staged.categories.map((node) => [node.key, node.parent_key, node.depth])).toEqual([
      ['footwear', null, 0],
      ['running', 'footwear', 1],
      ['trail', 'running', 2],
      ['sale', null, 0],
    ]);
    expect(await products(t)).toEqual([]);
    expect(await categoryTree(t)).toEqual([]);

    const result = await applyStaged(db, scope, staged.import_id, ['Sale']);
    expect(result).toEqual({
      import_id: staged.import_id,
      created: 2,
      updated: 0,
      unchanged: 0,
      rejected: 2,
      row_outcomes: [
        {
          row_number: 4,
          status: 'rejected',
          product_id: null,
          error_code: 'invalid_row',
          detail: 'Price "$12" is not a number with an optional currency code',
        },
        {
          row_number: 5,
          status: 'rejected',
          product_id: null,
          error_code: 'invalid_row',
          detail: 'title is required',
        },
        {
          row_number: 2,
          status: 'created',
          product_id: expect.any(String),
          error_code: '',
          detail: '',
        },
        {
          row_number: 3,
          status: 'created',
          product_id: expect.any(String),
          error_code: '',
          detail: '',
        },
      ],
    });
    expect(await categoryTree(t)).toEqual([
      ['Footwear', null],
      ['Running', 'Footwear'],
      ['Trail', 'Running'],
    ]);
    expect(await products(t)).toEqual([
      expect.objectContaining({ name: 'Road Runner', price: '89.50', image_url: '' }),
      expect.objectContaining({
        name: 'Trail Runner',
        price: '120.00',
        image_url: 'https://cdn.example/trail.png',
      }),
    ]);
    const read = await catalog(db, scope);
    const byName = new Map(read.categories.map((row) => [row.name, row]));
    expect(byName.get('Running')).toMatchObject({
      parent_id: byName.get('Footwear')!.id,
      product_count: 2,
    });
    expect(byName.get('Trail')).toMatchObject({
      parent_id: byName.get('Running')!.id,
      product_count: 1,
    });
    await freezeRevision(db, scope);
    const revision = await db
      .selectFrom('commerce_catalog_revisions')
      .select('revision_number')
      .where('workspace_id', '=', t.workspaceId)
      .where('project_id', '=', t.projectId)
      .executeTakeFirstOrThrow();
    expect(revision).toEqual({ revision_number: 1 });
  });
});

describe('category links', () => {
  it('reads the category depth of a very long chain up to a set level', async () => {
    const t = await fixtures.tenant();
    const scope = scopeOf(t);
    const links = Array.from({ length: 40 }, (_, at) => `level ${at} > level ${at + 1}`);
    await importCatalog(db, scope, `title,brand,category\nLamp,Acme,${links.join('|')}\n`);
    const page = await productMetrics(db, scope, {
      source: 'catalog',
      category: null,
      windowDays: 30,
      engine: null,
      promptSet: null,
      q: null,
      sort: 'name',
      cursor: null,
      limit: 10,
    });
    expect(page.items[0]!.feed!.category_depth).toBe(32);
  });

  it('moves a category to a new parent, but never under one of its own subcategories', async () => {
    const t = await fixtures.tenant();
    const scope = scopeOf(t);
    const file = (path: string) => `title,brand,category\nLamp,Acme,${path}\n`;
    await importCatalog(db, scope, file('Home > Lights > Desk > Reading'));
    await importCatalog(db, scope, file('Reading > Lights|Garden > Desk'));
    expect(await categoryTree(t)).toEqual([
      ['Desk', 'Garden'],
      ['Garden', null],
      ['Home', null],
      ['Lights', 'Home'],
      ['Reading', 'Desk'],
    ]);
  });
});

describe('the work of one import', () => {
  function counted() {
    const work = { statements: 0, products: 0 };
    const counting = db.withPlugin({
      transformQuery({ node }) {
        work.statements++;
        return node;
      },
      transformResult({ result }) {
        work.products += result.rows.filter((row) => 'description' in row).length;
        return Promise.resolve(result);
      },
    });
    return { counting, work };
  }
  const file = (from: number, to: number) =>
    [
      'link,title,brand,category',
      ...Array.from(
        { length: to - from },
        (_, at) =>
          `https://shop.example/p${from + at},Lamp ${from + at},Acme,Lamps > Range ${at % 5}`,
      ),
    ].join('\n');

  it('writes many rows in few statements and loads only the products they name', async () => {
    const t = await fixtures.tenant();
    const scope = scopeOf(t);
    const first = counted();
    expect(await importCatalog(first.counting, scope, file(0, 150))).toMatchObject({
      created: 150,
      rejected: 0,
    });
    expect(first.work.statements).toBeLessThan(60);
    const second = counted();
    expect(await importCatalog(second.counting, scope, file(140, 160))).toMatchObject({
      created: 10,
      unchanged: 10,
      updated: 0,
    });
    expect(second.work.products).toBeLessThanOrEqual(20);
    expect(await products(t)).toHaveLength(160);
  });

  it('runs one catalog write at a time for a project, past a failed one', async () => {
    const t = await fixtures.tenant();
    const scope = scopeOf(t);
    const running = { now: 0, most: 0 };
    const write = (fails: boolean) =>
      writeCatalog(db, scope, async (trx) => {
        running.most = Math.max(running.most, ++running.now);
        await sql`select 1`.execute(trx);
        running.now--;
        if (fails) throw new Error('refused');
        return 'written';
      });
    const settled = await Promise.allSettled([write(false), write(true), write(false)]);
    expect(settled.map((one) => (one.status === 'fulfilled' ? one.value : 'failed'))).toEqual([
      'written',
      'failed',
      'written',
    ]);
    expect(running.most).toBe(1);
  });

  it('answers a write that waited too long, and lets another project write meanwhile', async () => {
    const t = await fixtures.tenant();
    const scope = scopeOf(t);
    const other = { ...scope, projectId: await fixtures.project(t.workspaceId) };
    const limits = policy.commerce;
    const wait = limits.catalog_turn_wait_ms;
    limits.catalog_turn_wait_ms = 50;
    const finish = Promise.withResolvers<void>();
    const late = vi.fn(async () => 'late');
    try {
      const long = writeCatalog(db, scope, async () => {
        await finish.promise;
        return 'long';
      });
      const refused = writeCatalog(db, scope, late);
      expect(await writeCatalog(db, other, async () => 'elsewhere')).toBe('elsewhere');
      await expect(refused).rejects.toMatchObject({ status: 409, retryable: true });
      finish.resolve();
      expect(await long).toBe('long');
      expect(await writeCatalog(db, scope, async () => 'next')).toBe('next');
      expect(late).not.toHaveBeenCalled();
    } finally {
      finish.resolve();
      limits.catalog_turn_wait_ms = wait;
    }
  });
});

describe('import limits', () => {
  it('keeps the largest categories when a project is full, and says how many it left out', async () => {
    const t = await fixtures.tenant();
    const scope = scopeOf(t);
    const limits = policy.commerce;
    const most = limits.categories_max;
    limits.categories_max = 2;
    try {
      const file = (...names: string[]) =>
        [
          'link,title,brand,category',
          ...names.map((name) => `https://shop.example/${name},${name} lamp,Acme,${name}`),
        ].join('\n');
      const names = () =>
        db
          .selectFrom('commerce_categories')
          .select('name')
          .where('project_id', '=', t.projectId)
          .orderBy('name')
          .execute()
          .then((rows) => rows.map((row) => row.name));
      const lamps = 'https://shop.example/hall,Hall lamp,Acme,Hall|Desk\n';
      const content = `${file('Wall', 'Hall', 'Desk')}\n${lamps}`;
      const staged = await stageImport(db, scope, { format: 'csv', content, label: 'lamps.csv' });
      expect(staged.categories.map((node) => node.name)).toEqual(['Desk', 'Hall']);
      expect(staged.categories_left_out).toBe(1);
      expect(
        await applyCatalogImport(db, scope, { importId: staged.import_id, excluded: [] }),
      ).toMatchObject({
        created: 4,
        row_outcomes: [
          {
            row_number: 2,
            error_code: 'categories_full',
            detail: expect.stringMatching(/1 of its/u),
          },
          { row_number: 3, error_code: '' },
          { row_number: 4, error_code: '' },
          { row_number: 5, error_code: '' },
        ],
      });
      expect(await names()).toEqual(['Desk', 'Hall']);
      expect(
        await importCatalog(
          db,
          scope,
          'link,title,brand,category\nhttps://shop.example/oak,Oak lamp,Acme,Desk|Oak\n',
        ),
      ).toMatchObject({ created: 1 });
      expect(await names()).toEqual(['Desk', 'Hall']);
    } finally {
      limits.categories_max = most;
    }
  });

  it('creates no category the review did not show when the person leaves out one it did', async () => {
    const t = await fixtures.tenant();
    const scope = scopeOf(t);
    const limits = policy.commerce;
    const most = limits.categories_max;
    limits.categories_max = 1;
    try {
      const rows = ['Hall', 'Hall', 'Hall', 'Desk', 'Desk', 'Wall', 'Hall > Wall'].map(
        (name, at) => `https://shop.example/${at},Lamp ${at},Acme,${name}`,
      );
      const content = ['link,title,brand,category', ...rows].join('\n');
      const staged = await stageImport(db, scope, { format: 'csv', content, label: 'lamps.csv' });
      expect(staged.categories.map((node) => node.name)).toEqual(['Hall']);
      const result = await applyCatalogImport(db, scope, {
        importId: staged.import_id,
        excluded: ['hall'],
      });
      const missed = result.row_outcomes.filter((row) => row.error_code === 'categories_full');
      expect(missed.map((row) => row.row_number)).toEqual([5, 6, 7]);
      const kept = await db
        .selectFrom('commerce_categories')
        .select('name')
        .where('project_id', '=', t.projectId)
        .execute();
      expect(kept).toEqual([]);
    } finally {
      limits.categories_max = most;
    }
  });

  it('lists products up to the category links one read may hold, with every category and total', async () => {
    const t = await fixtures.tenant();
    const scope = scopeOf(t);
    await importCatalog(
      db,
      scope,
      [
        'link,title,brand,category',
        ...['A,Acme,Desk|Floor', 'B,Acme,', 'C,Acme,Desk|Wall', 'D,Acme,Wall'].map(
          (row, at) => `https://shop.example/${at},${row}`,
        ),
      ].join('\n'),
    );
    const limits = policy.commerce;
    const most = limits.catalog_link_limit;
    const names = async () => (await catalog(db, scope)).products.map((row) => row.name);
    expect(await names()).toEqual(['A', 'B', 'C', 'D']);
    limits.catalog_link_limit = 3;
    try {
      const cut = await catalog(db, scope);
      expect(cut.products.map((row) => [row.name, row.category_ids.length])).toEqual([
        ['A', 2],
        ['B', 0],
      ]);
      expect(cut.product_total).toBe(4);
      expect(cut.categories.map((row) => [row.name, row.product_count])).toEqual([
        ['Desk', 2],
        ['Wall', 2],
        ['Floor', 1],
      ]);
    } finally {
      limits.catalog_link_limit = most;
    }
  });

  it('says which rows share a brand and name with too many products to be credited', async () => {
    const t = await fixtures.tenant();
    const most = shelfPolicy.credited_products_max;
    shelfPolicy.credited_products_max = 1;
    try {
      const rows = ['Oak lamp', 'Desk lamp', 'desk lamp'].map(
        (name, at) => `https://shop.example/${at},${name},Acme`,
      );
      const file = ['link,title,brand', ...rows].join('\n');
      const { row_outcomes: outcomes } = await importCatalog(db, scopeOf(t), file);
      expect(outcomes.map((row) => [row.row_number, row.detail.slice(0, 20)])).toEqual([
        [3, 'More than 1 products'],
        [4, 'More than 1 products'],
        [2, ''],
      ]);
    } finally {
      shelfPolicy.credited_products_max = most;
    }
  });

  const limits = policy.commerce;
  const kept = { ...limits };
  afterEach(() => {
    Object.assign(limits, kept);
    vi.unstubAllEnvs();
  });
  const rows = (...names: string[]) =>
    [
      'title,brand,sku,link',
      ...names.map((name) => `${name},Acme,${name}-1,https://shop.example/${name}`),
    ].join('\n');

  it('keeps updating a full catalog and reports each row that would add a product', async () => {
    const t = await fixtures.tenant();
    const scope = scopeOf(t);
    await importCatalog(db, scope, rows('Ash', 'Birch', 'Cedar'));
    limits.import_catalog_products_max = 2;
    const result = await importCatalog(
      db,
      scope,
      `${rows('Ash', 'Elm')}\nCedar tree,Acme,Cedar-1,https://shop.example/Cedar`,
    );
    expect(result).toMatchObject({ created: 0, updated: 1, unchanged: 1, rejected: 1 });
    expect(result.row_outcomes[0]).toMatchObject({ row_number: 3, error_code: 'catalog_full' });
    expect((await products(t)).map((row) => row.name)).toEqual(['Ash', 'Birch', 'Cedar tree']);
    expect((await catalog(db, scope)).product_total).toBe(3);

    const [ash, birch] = await products(t);
    for (const { id } of [ash!, birch!]) await setProductLifecycle(db, scope, id, 'archived');
    expect(await importCatalog(db, scope, rows('Ash', 'Elm', 'Fir'))).toMatchObject({
      created: 1,
      unchanged: 1,
      rejected: 1,
    });
  });

  it('imports a file again once products it could not add fit', async () => {
    holdClock();
    const t = await fixtures.tenant();
    const scope = scopeOf(t);
    limits.import_catalog_products_max = 1;
    const file = rows('Ash', 'Elm');
    expect(await importCatalog(db, scope, file)).toMatchObject({ created: 1, rejected: 1 });
    const [ash] = await products(t);
    await setProductLifecycle(db, scope, ash!.id, 'archived');
    vi.stubEnv('ABUSE_CATALOG_IMPORT_KILOBYTES_PER_WORKSPACE_DAILY', '1');
    await expect(importCatalog(db, scope, file)).rejects.toMatchObject({ status: 429 });
    vi.unstubAllEnvs();
    const again = await importCatalog(db, scope, file);
    expect(again).toMatchObject({ created: 1, unchanged: 1, rejected: 0 });
    expect(await importCatalog(db, scope, file)).toEqual(again);
  });

  it('counts new files against a daily size per workspace, not a file it already holds', async () => {
    holdClock();
    const t = await fixtures.tenant();
    const scope = scopeOf(t);
    vi.stubEnv('ABUSE_CATALOG_IMPORT_KILOBYTES_PER_WORKSPACE_DAILY', '1');
    const stage = (name: string) =>
      stageImport(db, scope, { format: 'csv', content: rows(name), label: name });
    const first = await stage('One');
    expect((await stage('One')).import_id).toBe(first.import_id);
    await expect(stage('Two')).rejects.toMatchObject({
      status: 429,
      message: 'The daily limit for catalog imports is reached. Try again after midnight UTC.',
    });
  });

  it('rejects a product in very many categories and a file with too many in total', async () => {
    const t = await fixtures.tenant();
    const scope = scopeOf(t);
    const many = Array.from({ length: 251 }, (_, at) => `c${at}`).join('|');
    const content = `title,brand,category\nLamp,Acme,${many}\nDesk,Acme,Desks|Oak\n`;
    const staged = await stageImport(db, scope, { format: 'csv', content, label: 'x' });
    expect(staged).toMatchObject({ products: 1, rejected: 1 });
    limits.import_membership_max = 3;
    const spellings = 'title,brand,category\nDesk,Acme,Oak > Low|oak > High\n';
    await stageImport(db, scope, { format: 'csv', content: spellings, label: 'x' });
    limits.import_membership_max = 1;
    await expect(
      stageImport(db, scope, { format: 'csv', content: `${content}\n`, label: 'x' }),
    ).rejects.toMatchObject({ status: 422 });
  });
});

describe('re-imports', () => {
  it('returns the same import for the same content and leaves an unchanged catalog unchanged', async () => {
    const t = await fixtures.tenant();
    const scope = scopeOf(t);
    const label = 'catalog.csv';
    const first = await stageImport(db, scope, { format: 'csv', content: TEMPLATE, label });
    const again = await stageImport(db, scope, { format: 'csv', content: TEMPLATE, label });
    expect(again.import_id).toBe(first.import_id);
    const applied = await applyStaged(db, scope, first.import_id, []);
    await freezeRevision(db, scope);
    expect(await applyStaged(db, scope, first.import_id, [])).toEqual(applied);
    expect(
      (await stageImport(db, scope, { format: 'csv', content: TEMPLATE, label })).result,
    ).toEqual(applied);
    const repeat = await importCatalog(db, scope, `${TEMPLATE}\n`);
    expect(repeat).toMatchObject({ created: 0, updated: 0, unchanged: 2, rejected: 2 });
    const observations = await db
      .selectFrom('commerce_product_observations')
      .select('csv_import_id')
      .where('workspace_id', '=', t.workspaceId)
      .where('project_id', '=', t.projectId)
      .execute();
    expect(observations).toHaveLength(4);
    expect(await products(t)).toHaveLength(2);
    await freezeRevision(db, scope);
    const revisions = await db
      .selectFrom('commerce_catalog_revisions')
      .select('id')
      .where('workspace_id', '=', t.workspaceId)
      .where('project_id', '=', t.projectId)
      .execute();
    expect(revisions).toHaveLength(1);
  });

  it('keeps products without links apart and finds each one again on the next import', async () => {
    const t = await fixtures.tenant();
    const scope = scopeOf(t);
    const file = (price: number) =>
      [
        'title,brand,sku,gtin,price',
        `Trail,Acme,,,${price}`,
        `Road,Acme,,,${price}`,
        `Boot,Acme,BT-1,,${price}`,
        `Boot,Acme,BT-2,,${price}`,
        `Sock,Acme,,4006381333931,${price}`,
      ].join('\n');
    const catalog = async () =>
      (await products(t))
        .map((row) => [row.id, row.name, row.canonical_url, row.price])
        .sort((a, b) => String(a).localeCompare(String(b)));
    expect(await importCatalog(db, scope, file(10))).toMatchObject({ created: 5, rejected: 0 });
    const first = await catalog();
    expect(first.map(([, name]) => name).sort()).toEqual(['Boot', 'Boot', 'Road', 'Sock', 'Trail']);
    expect(await importCatalog(db, scope, `${file(10)}\n`)).toMatchObject({
      created: 0,
      unchanged: 5,
      rejected: 0,
    });
    expect(await importCatalog(db, scope, file(12))).toMatchObject({ created: 0, updated: 5 });
    expect(await catalog()).toEqual(first.map(([id, name]) => [id, name, '', '12.00']));
  });

  it('never stores two products under one link', async () => {
    const t = await fixtures.tenant();
    const scope = scopeOf(t);
    const url = 'https://shop.example/products/trail';
    await newProduct(db, scope, url);
    await expect(newProduct(db, scope, url)).rejects.toMatchObject({ code: '23505' });
  });

  it('reports a later row repeating a product of the same file, categories included, as unchanged', async () => {
    const t = await fixtures.tenant();
    const row = 'Trail,Acme,TR-1,Footwear > Running';
    const result = await importCatalog(
      db,
      scopeOf(t),
      `title,brand,sku,category\n${row}\n${row}\n`,
    );
    expect(result).toMatchObject({ created: 1, updated: 0, unchanged: 1, rejected: 0 });
  });

  it('updates the product a SKU matches under a different URL and records that URL as an alias', async () => {
    const t = await fixtures.tenant();
    const scope = scopeOf(t);
    await importCatalog(
      db,
      scope,
      'title,brand,sku,link\nTrail,Acme,TR-1,https://shop.example/products/trail\n',
    );
    const moved = await importCatalog(
      db,
      scope,
      'title,brand,sku,link,price\nTrail Runner,Acme,TR-1,https://shop.example/trail-v2,99\n',
    );
    expect(moved).toMatchObject({ created: 0, updated: 1 });
    expect(await products(t)).toEqual([
      expect.objectContaining({
        name: 'Trail Runner',
        canonical_url: 'https://shop.example/products/trail',
        price: '99.00',
      }),
    ]);
    const latest = await db
      .selectFrom('commerce_product_observations')
      .select('observed_fields')
      .where('workspace_id', '=', t.workspaceId)
      .where('project_id', '=', t.projectId)
      .where('csv_import_id', '=', moved.import_id)
      .executeTakeFirstOrThrow();
    expect(latest.observed_fields).toMatchObject({ alias_url: 'https://shop.example/trail-v2' });
  });
});

describe('Merchant Center feeds', () => {
  it('turn an item group into one product whose catalog price is the variant range', async () => {
    const t = await fixtures.tenant();
    const scope = scopeOf(t);
    const result = await importCatalog(
      db,
      scope,
      catalogFile('merchant-center.xml'),
      'merchant_center',
    );
    expect(result).toMatchObject({ created: 2, rejected: 0 });
    await db
      .updateTable('commerce_products')
      .set({ attributes: JSON.stringify({ rating: 4.2, review_count: 31 }) })
      .where('workspace_id', '=', scope.workspaceId)
      .where('name', '=', 'Wool Sock')
      .execute();
    const page = await productMetrics(db, scope, {
      source: 'catalog',
      category: null,
      windowDays: 30,
      engine: null,
      promptSet: null,
      q: null,
      sort: 'name',
      cursor: null,
      limit: 10,
    });
    expect(page.items.map((row) => [row.name, row.catalog_price])).toEqual([
      ['Trail Runner - Size 9', { min: 119, max: 129, list: null, currency: 'EUR' }],
      ['Wool Sock', { min: 12, max: 12, list: null, currency: 'EUR' }],
    ]);
    expect(page.items.map((row) => [row.catalog_rating, row.rating.median])).toEqual([
      [null, null],
      [{ value: 4.2, reviews: 31 }, null],
    ]);
  });
});

describe('product variants', () => {
  const shoe = (at: number, variant: Record<string, unknown> = {}) => ({
    id: at,
    title: `Shoe ${at}`,
    handle: `shoe-${at}`,
    vendor: 'Acme',
    variants: [
      { title: 'Size 9', sku: `S${at}-9`, price: '19.50', ...variant },
      { title: 'Size 10', sku: `S${at}-10`, price: '21.00' },
    ],
  });
  const store = (shoes: readonly unknown[]) =>
    JSON.stringify({ store: 'acme.example', pages: [JSON.stringify({ products: shoes })] });
  const variantsOf = async (t: Tenant) =>
    (
      await db
        .selectFrom('commerce_products')
        .select(sql<string>`variants->0->>'title'`.as('title'))
        .where('workspace_id', '=', t.workspaceId)
        .orderBy('name')
        .execute()
    ).map((row) => row.title);

  it('stay unchanged on the same import, and are kept by a file without them', async () => {
    const t = await fixtures.tenant();
    const scope = scopeOf(t);
    const shoes = [shoe(1), shoe(2)];
    expect(await importCatalog(db, scope, store(shoes), 'shopify')).toMatchObject({ created: 2 });
    expect(await importCatalog(db, scope, `${store(shoes)} `, 'shopify')).toMatchObject({
      updated: 0,
      unchanged: 2,
    });
    expect(
      await importCatalog(db, scope, store([shoe(1, { title: 'Wide' }), shoe(2)]), 'shopify'),
    ).toMatchObject({ updated: 1, unchanged: 1 });
    expect(
      await importCatalog(
        db,
        scope,
        'link,title,brand,description\nhttps://acme.example/products/shoe-1,Shoe 1,Acme,Light\n',
      ),
    ).toMatchObject({ updated: 1 });
    expect(await variantsOf(t)).toEqual(['Wide', 'Size 9']);
  });

  it('reject only the product whose variant text is too long', async () => {
    const t = await fixtures.tenant();
    const shoes = [shoe(1, { sku: 'x'.repeat(2049) }), shoe(2, { sku: 'x'.repeat(2048) })];
    expect(await importCatalog(db, scopeOf(t), store(shoes), 'shopify')).toMatchObject({
      created: 1,
      rejected: 1,
    });
  });
});

it('applies a staged catalog without a transaction open while it waits to be read', async () => {
  const t = await fixtures.tenant();
  const staged = await stageImport(db, scopeOf(t), {
    format: 'csv',
    content: `title,brand,link\nShoe,Acme,https://shop.test/shoe`,
    label: 'catalog.csv',
  });
  const applied = await whileComputeIsBusy((database) =>
    applyCatalogImport(database, scopeOf(t), { importId: staged.import_id, excluded: [] }),
  );
  expect(applied).toMatchObject({ created: 1, rejected: 0 });
});

describe('workspace boundaries', () => {
  it('never applies or reveals another workspace’s import', async () => {
    const owner = await fixtures.tenant();
    const other = await fixtures.tenant();
    const staged = await stageImport(db, scopeOf(owner), {
      format: 'csv',
      content: TEMPLATE,
      label: 'catalog.csv',
    });
    await expect(applyStaged(db, scopeOf(other), staged.import_id, [])).rejects.toMatchObject({
      status: 404,
    });
    await expect(
      applyStaged(
        db,
        { workspaceId: owner.workspaceId, projectId: other.projectId },
        staged.import_id,
        [],
      ),
    ).rejects.toMatchObject({ status: 404 });
    const theirs = await stageImport(db, scopeOf(other), {
      format: 'csv',
      content: TEMPLATE,
      label: 'catalog.csv',
    });
    expect(theirs.import_id).not.toBe(staged.import_id);
    expect(theirs.result).toBeNull();
    expect(await products(owner)).toEqual([]);
    expect(await products(other)).toEqual([]);
  });
});
