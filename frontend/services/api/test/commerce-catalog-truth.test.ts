import { sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { policy } from '../src/config.ts';
import { lockCatalog, newProduct } from '../src/commerce/catalog-store.ts';
import { editProduct, setProductLifecycle } from '../src/commerce/edits.ts';
import { enqueueCatalogProjection, projectCatalog } from '../src/commerce/projection.ts';
import type { Database } from '../src/db/database.ts';
import { record } from '../src/db/json.ts';
import { commerceFixture } from './commerce-support.ts';
import { SiteFixtures } from './site-health-fixtures.ts';
import { testDatabase } from './support.ts';

const db = testDatabase();
type Seed = { workspaceId: string; projectId: string; userId: string; crawlId: string };
const seeds: Seed[] = [];
const pagesPerLock = policy.commerce.projection.pages_per_lock;
beforeAll(() => {
  policy.commerce.projection.pages_per_lock = 1;
});
afterAll(async () => {
  policy.commerce.projection.pages_per_lock = pagesPerLock;
  for (const s of seeds) {
    await db.deleteFrom('workspaces').where('id', '=', s.workspaceId).execute();
    await db.deleteFrom('users').where('id', '=', s.userId).execute();
  }
  await db.destroy();
});

function projectionTasks(scope: Seed) {
  return db
    .selectFrom('analytics_tasks')
    .selectAll()
    .where('workspace_id', '=', scope.workspaceId)
    .where('task_kind', '=', 'commerce_catalog_projection')
    .execute();
}
async function execute(taskId: string, worker: Database = db) {
  const task = await db
    .selectFrom('analytics_tasks')
    .selectAll()
    .where('id', '=', taskId)
    .executeTakeFirstOrThrow();
  await projectCatalog(task, { db: worker, maxAttempts: 3, checkCancelled: async () => {} });
}

describe('catalog truth across locales and re-crawls', () => {
  const saucony = 'https://www.saucony.com';
  const page = (path: string, title: string, facts: Record<string, unknown>) => ({
    url: `${saucony}${path}`,
    kind: 'product',
    facts: {
      canonical_url: `${saucony}${path}`,
      title,
      headings: { h1_texts: [] },
      accessibility: { document_language: 'en-US' },
      ...facts,
    },
  });
  const shown = (visible: string, sku: string) => ({
    commerce: { visible_price: visible },
    structured_data: { product: { sku: [sku] } },
  });
  async function crawled(pages: unknown[], project: { brand: string; site: string }) {
    const s = await commerceFixture<Seed>('pages', JSON.stringify(pages));
    seeds.push(s);
    await enqueueCatalogProjection(db, s, s.crawlId);
    await db
      .updateTable('projects')
      .set({ brand_name: project.brand, website_url: project.site })
      .where('workspace_id', '=', s.workspaceId)
      .where('id', '=', s.projectId)
      .execute();
    for (const task of await projectionTasks(s)) await execute(task.id);
    return s;
  }
  async function recrawlTask(s: Seed, pages: unknown[]) {
    const crawlId = await commerceFixture<string>(
      'recrawl',
      JSON.stringify(s),
      JSON.stringify(pages),
    );
    await enqueueCatalogProjection(db, s, crawlId);
    return (await projectionTasks(s)).find((row) => record(row.payload).crawl_id === crawlId)!.id;
  }
  async function recrawled(s: Seed, pages: unknown[]) {
    await execute(await recrawlTask(s, pages));
  }
  const catalogRows = (s: Seed) =>
    db
      .selectFrom('commerce_products')
      .select([
        'id',
        'name',
        'price',
        'price_max',
        'list_price',
        'currency',
        'lifecycle_state',
        'canonical_url',
        'image_url',
      ])
      .where('workspace_id', '=', s.workspaceId)
      .where('project_id', '=', s.projectId)
      .orderBy('name')
      .orderBy('id')
      .execute();

  it("takes products from the project's own locale only, with a currency, a list price and no banner price, and keeps lines apart", async () => {
    const s = await crawled(
      [
        page(
          '/en/hurricane-kdz/SK1.html',
          "Big Kid's Hurricane KDZ - Black",
          shown('$34.95', 'SK1'),
        ),
        page(
          '/CA/en_CA/hurricane-kdz/SK1.html',
          "Big Kid's Hurricane KDZ - Black",
          shown('$119.00', 'SK1C'),
        ),
        page(
          '/en/kinvara-14/SK2.html',
          "Big Kid's Kinvara 14 A/C Sneaker",
          shown('Sale Price $35.95 Original price: $60.00', 'SK2'),
        ),
        page(
          '/en/jazz-81/S70539.html',
          'Saucony Originals - Jazz 81 - Navy',
          shown('$70.00', 'S70539'),
        ),
        page(
          '/en/shadow-6000/S70441.html',
          'Saucony Originals - Shadow 6000',
          shown('$90.00', 'S70441'),
        ),
        page('/en/ride-17-m/S20924.html', "Ride 17 - Men's - Black", shown('$140.00', 'S20924')),
        page('/en/ride-17-w/S10924.html', "Ride 17 - Women's - Blue", shown('$140.00', 'S10924')),
        page('/en/egift-card/11943Z.html', 'eGift Card', shown('$10.00', '11943Z')),
      ],
      { brand: 'Saucony', site: `${saucony}/en/home` },
    );
    expect(
      (await catalogRows(s)).map((row) => [
        row.name,
        row.price,
        row.price_max,
        row.list_price,
        row.currency,
      ]),
    ).toEqual([
      ["Big Kid's Hurricane KDZ", '34.95', null, null, 'USD'],
      ["Big Kid's Kinvara 14 A/C Sneaker", '35.95', null, '60.00', 'USD'],
      ["Ride 17 - Men's", '140.00', null, null, 'USD'],
      ["Ride 17 - Women's", '140.00', null, null, 'USD'],
      ['Saucony Originals - Jazz 81', '70.00', null, null, 'USD'],
      ['Saucony Originals - Shadow 6000', '90.00', null, null, 'USD'],
    ]);
  });

  it('after a complete re-crawl drops missing pages, archives a product with none left, clears a vanished price and keeps a restore', async () => {
    const s = await crawled(
      [
        page(
          '/en/hurricane-kdz/SK1.html',
          "Big Kid's Hurricane KDZ - Black",
          shown('$34.95', 'SK1'),
        ),
        page(
          '/en/hurricane-kdz/SK1-red.html',
          "Big Kid's Hurricane KDZ - Red",
          shown('$44.95', 'SK1R'),
        ),
        page('/en/fortify-short/57984W.html', 'Fortify 6" Short', shown('$45.00', '57984W')),
      ],
      { brand: 'Saucony', site: `${saucony}/en/home` },
    );
    await recrawled(s, [
      page('/en/hurricane-kdz/SK1.html', "Big Kid's Hurricane KDZ - Black", shown('', 'SK1')),
    ]);
    const rows = await catalogRows(s);
    expect(rows.map((row) => [row.name, row.price, row.price_max, row.lifecycle_state])).toEqual([
      ["Big Kid's Hurricane KDZ", null, null, 'active'],
      ['Fortify 6" Short', '45.00', null, 'archived'],
    ]);
    const fortify = rows.find((row) => row.lifecycle_state === 'archived')!;
    await setProductLifecycle(db, s, fortify.id, 'active');
    await recrawled(s, [
      page('/en/hurricane-kdz/SK1.html', "Big Kid's Hurricane KDZ - Black", shown('$34.95', 'SK1')),
    ]);
    expect((await catalogRows(s)).map((row) => [row.name, row.price, row.lifecycle_state])).toEqual(
      [
        ["Big Kid's Hurricane KDZ", '34.95', 'active'],
        ['Fortify 6" Short', '45.00', 'active'],
      ],
    );
  });

  const fortifyAndRide = [
    page('/en/fortify-short/57984W.html', 'Fortify 6" Short', shown('$45.00', '57984W')),
    page('/en/ride-17-m/S20924.html', "Ride 17 - Men's - Black", shown('$140.00', 'S20924')),
  ];

  it('keeps a page that answers 503 on a complete re-crawl and drops one that answers 404', async () => {
    const s = await crawled(fortifyAndRide, { brand: 'Saucony', site: `${saucony}/en/home` });
    await recrawled(s, [
      {
        ...page('/en/fortify-short/57984W.html', 'Fortify 6" Short', shown('', '57984W')),
        status: 503,
      },
      {
        ...page('/en/ride-17-m/S20924.html', "Ride 17 - Men's - Black", shown('', 'S20924')),
        status: 404,
      },
    ]);
    expect((await catalogRows(s)).map((row) => [row.name, row.price, row.lifecycle_state])).toEqual(
      [
        ['Fortify 6" Short', '45.00', 'active'],
        ["Ride 17 - Men's", '140.00', 'archived'],
      ],
    );
  });

  it('archives a product whose page a partial crawl finds removed, not one it is refused or never reads', async () => {
    const s = await crawled(
      [
        ...fortifyAndRide,
        page('/en/jazz-81/S70539.html', 'Jazz 81 - Navy', shown('$70.00', 'S70539')),
      ],
      { brand: 'Saucony', site: `${saucony}/en/home` },
    );
    const profile = await db
      .selectFrom('site_health_profiles')
      .select(['id', 'root_url'])
      .where('workspace_id', '=', s.workspaceId)
      .executeTakeFirstOrThrow();
    const site = new SiteFixtures(db);
    const tenant = { ...s, profileId: profile.id, root: profile.root_url };
    const next = {
      ...tenant,
      crawlId: await site.sibling(tenant, {
        created_at: new Date(Date.now() + 60_000),
        inventory_complete: false,
      }),
    };
    const urls = await db
      .selectFrom('site_urls')
      .select(['id', 'normalized_url'])
      .where('workspace_id', '=', s.workspaceId)
      .execute();
    const idOf = (part: string) => urls.find((row) => row.normalized_url.includes(part))!.id;
    await site.failedPage(next, idOf('fortify-short'), 404);
    await site.failedPage(next, idOf('ride-17-m'), 403);
    await enqueueCatalogProjection(db, s, next.crawlId);
    const task = (await projectionTasks(s)).find(
      (row) => record(row.payload).crawl_id === next.crawlId,
    );
    await execute(task!.id);
    expect((await catalogRows(s)).map((row) => [row.name, row.lifecycle_state])).toEqual([
      ['Fortify 6" Short', 'archived'],
      ['Jazz 81', 'active'],
      ["Ride 17 - Men's", 'active'],
    ]);
  });

  it('never joins a product group across currencies when the site URL names no locale', async () => {
    const grouped = (path: string, visible: string, language: string) =>
      page(path, "Big Kid's Hurricane KDZ - Black", {
        commerce: { visible_price: visible },
        structured_data: { product: { sku: ['SK1'], group_id: ['SK1'] } },
        accessibility: { document_language: language },
      });
    const s = await crawled(
      [
        grouped('/en/hurricane-kdz/SK1.html', '$34.95', 'en-US'),
        grouped('/CA/en_CA/hurricane-kdz/SK1.html', '$119.00', 'en-CA'),
      ],
      { brand: 'Saucony', site: saucony },
    );
    expect(
      (await catalogRows(s)).map((row) => [row.price, row.price_max, row.currency]).sort(),
    ).toEqual([
      ['119.00', null, 'CAD'],
      ['34.95', null, 'USD'],
    ]);
  });

  it('splits a row that merged two sub-brand models on the next crawl and keeps the canonical row', async () => {
    const jazz = page(
      '/en/jazz-81/S70539.html',
      'Saucony Originals - Jazz 81 - Navy',
      shown('$70.00', 'S70539'),
    );
    const shadow = page(
      '/en/shadow-6000/S70441.html',
      'Saucony Originals - Shadow 6000',
      shown('$90.00', 'S70441'),
    );
    const s = await crawled([jazz], { brand: 'Saucony', site: `${saucony}/en/home` });
    const [merged] = await catalogRows(s);
    await db
      .updateTable('commerce_products')
      .set({
        name: 'Saucony Originals',
        price_max: '90.00',
        variants: JSON.stringify([
          {
            title: 'Saucony Originals - Jazz 81 - Navy',
            sku: 'S70539',
            gtin: '',
            price: 70,
            url: jazz.url,
          },
          {
            title: 'Saucony Originals - Shadow 6000',
            sku: 'S70441',
            gtin: '',
            price: 90,
            url: shadow.url,
          },
        ]),
      })
      .where('id', '=', merged!.id)
      .execute();
    await recrawled(s, [shadow, jazz]);
    const rows = await catalogRows(s);
    expect(rows.map((row) => [row.name, row.price, row.price_max, row.lifecycle_state])).toEqual([
      ['Saucony Originals - Jazz 81', '70.00', null, 'active'],
      ['Saucony Originals - Shadow 6000', '90.00', null, 'active'],
    ]);
    expect(rows[0]!.id).toBe(merged!.id);
  });

  it('merges variants by group and across a blank currency, never onto a test page, and folds a split row back', async () => {
    const ridge = (path: string, title: string, facts: Record<string, unknown>) => ({
      url: `https://ridge.com${path}`,
      kind: 'product',
      facts: {
        canonical_url: `https://ridge.com${path}`,
        title,
        headings: { h1_texts: [] },
        ...facts,
      },
    });
    const offer = (price: string, extra: Record<string, unknown> = {}) => ({
      structured_data: { product: { price: [price], price_currency: ['USD'], ...extra } },
    });
    const s = await crawled(
      [
        ridge('/products/test-card', 'Ridge Wallet - Test Card', offer('48')),
        ridge('/products/aluminum-gunmetal', 'Ridge Wallet - Aluminum Gunmetal', {
          ...offer('99'),
          open_graph: { 'og:image': 'https://cdn.ridge.com/gunmetal.jpg' },
        }),
        ridge('/products/carbon-fiber', 'Ridge Wallet - Carbon Fiber', {
          commerce: { visible_price: '$150' },
          open_graph: { 'og:image': 'https://cdn.ridge.com/carbon.jpg' },
        }),
        ridge('/collections/carbon', '3K WEAVE', offer('150')),
        ridge('/products/carry-on-black', 'Carry-On - Black', offer('395', { group_id: ['G1'] })),
        ridge(
          '/products/the-carry-on-navy',
          'The Carry-On Luggage - Navy',
          offer('295', { group_id: ['G1'] }),
        ),
      ],
      { brand: 'Ridge', site: 'https://ridge.com/' },
    );
    const images: Record<string, string> = {
      'https://ridge.com/products/aluminum-gunmetal': 'https://cdn.ridge.com/gunmetal.jpg',
      'https://ridge.com/products/carbon-fiber': 'https://cdn.ridge.com/carbon.jpg',
    };
    const rows = await catalogRows(s);
    expect(rows.map((row) => [row.name, row.price, row.price_max, row.currency])).toEqual([
      ['Carry-On', '295.00', '395.00', 'USD'],
      ['Ridge Wallet', '99.00', '150.00', 'USD'],
    ]);
    const wallet = rows.find((row) => row.name === 'Ridge Wallet')!;
    expect(wallet.image_url).toBe(images[wallet.canonical_url]);
    const moved = Object.keys(images).find((url) => url !== wallet.canonical_url)!;
    const split = await newProduct(db, s, moved);
    await db
      .updateTable('commerce_products')
      .set({
        name: 'Ridge Wallet',
        brand: 'Ridge',
        currency: 'USD',
        variants: JSON.stringify([
          { title: 'Ridge Wallet', sku: '', gtin: '', price: 150, url: moved },
        ]),
        field_sources: JSON.stringify({
          name: { kind: 'site_health' },
          variants: { kind: 'site_health' },
        }),
      })
      .where('id', '=', split.id)
      .execute();
    await db
      .updateTable('commerce_products')
      .set({
        variants: sql`(select jsonb_agg(v) from jsonb_array_elements(variants) v where v->>'url' <> ${moved})`,
      })
      .where('id', '=', wallet.id)
      .execute();
    await recrawled(s, [
      ridge('/products/aluminum-gunmetal', 'Ridge Wallet - Aluminum Gunmetal', {
        ...offer('99'),
        open_graph: { 'og:image': images['https://ridge.com/products/aluminum-gunmetal'] },
      }),
      ridge('/products/carbon-fiber', 'Ridge Wallet - Carbon Fiber', {
        commerce: { visible_price: '$150' },
        open_graph: { 'og:image': images['https://ridge.com/products/carbon-fiber'] },
      }),
    ]);
    const after = (await catalogRows(s)).filter((row) => row.name === 'Ridge Wallet');
    expect(after.map((row) => row.lifecycle_state).sort()).toEqual(['active', 'archived']);
    const kept = after.find((row) => row.lifecycle_state === 'active')!;
    expect([kept.price, kept.price_max]).toEqual(['99.00', '150.00']);
    expect(kept.image_url).toBe(images[kept.canonical_url]);
  });

  const refreshes = (s: Seed) =>
    db
      .selectFrom('analytics_tasks')
      .select('status')
      .where('workspace_id', '=', s.workspaceId)
      .where('project_id', '=', s.projectId)
      .where('task_kind', '=', 'opportunity_refresh')
      .execute();
  const named = async (s: Seed) => (await catalogRows(s)).map((row) => [row.name, row.price]);
  function crashingAfter(transactions: number): Database {
    let opened = 0;
    return new Proxy(db, {
      get(target, key) {
        if (key === 'transaction')
          return () => {
            opened += 1;
            if (opened > transactions) throw new Error('worker lost');
            return target.transaction();
          };
        const value: unknown = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }
  const home = { brand: 'Saucony', site: `${saucony}/en/home` };

  it('reports no catalog change for a run stopped between page locks, and a rerun finishes it once', async () => {
    const pages = (suffix: string, cents: string) =>
      ['A1', 'B1', 'C1'].map((sku, index) =>
        page(
          `/en/p/${sku}.html`,
          `Model ${sku}${suffix} - Black`,
          shown(`$${index + 1}${cents}`, sku),
        ),
      );
    const s = await crawled(pages('', '0.00'), home);
    await db
      .deleteFrom('analytics_tasks')
      .where('workspace_id', '=', s.workspaceId)
      .where('task_kind', '=', 'opportunity_refresh')
      .execute();
    const taskId = await recrawlTask(s, pages(' Two', '1.00'));
    await expect(execute(taskId, crashingAfter(2))).rejects.toThrow('worker lost');
    const partial = await named(s);
    expect(partial.filter(([name]) => String(name).endsWith('Two'))).toHaveLength(2);
    expect(await refreshes(s)).toEqual([]);
    await execute(taskId);
    expect(await named(s)).toEqual([
      ['Model A1 Two', '11.00'],
      ['Model B1 Two', '21.00'],
      ['Model C1 Two', '31.00'],
    ]);
    expect(await refreshes(s)).toHaveLength(1);
    const observations = await db
      .selectFrom('commerce_product_observations')
      .select((eb) => eb.fn.countAll<string>().as('n'))
      .where('workspace_id', '=', s.workspaceId)
      .where('project_id', '=', s.projectId)
      .where('source_kind', '=', 'site_health')
      .executeTakeFirstOrThrow();
    expect(Number(observations.n)).toBe(6);
  });

  it('keeps a price edit that commits after the projection read its source pages', async () => {
    const fortify = (visible: string) =>
      page('/en/fortify-short/57984W.html', 'Fortify 6" Short', shown(visible, '57984W'));
    const s = await crawled([fortify('$45.00')], home);
    const [fortified] = await catalogRows(s);
    const taskId = await recrawlTask(s, [fortify('$50.00')]);
    let projected: Promise<void> = Promise.resolve();
    await db.transaction().execute(async (trx) => {
      await lockCatalog(trx, s);
      const { rows } = await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(trx);
      projected = execute(taskId);
      await expect
        .poll(
          async () =>
            (
              await sql<{ n: number }>`select count(*)::int as n from pg_stat_activity
                where ${rows[0]!.pid} = any(pg_blocking_pids(pid))`.execute(db)
            ).rows[0]!.n,
        )
        .toBe(1);
      await editProduct(trx, s, fortified!.id, { price: 40 });
    });
    await projected;
    expect(await named(s)).toEqual([['Fortify 6" Short', '40.00']]);
  });
});
