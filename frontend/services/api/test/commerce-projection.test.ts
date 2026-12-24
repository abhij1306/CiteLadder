import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';
import { policy } from '../src/config.ts';
import { editProduct } from '../src/commerce/edits.ts';
import { enqueueCatalogProjection, projectCatalog } from '../src/commerce/projection.ts';
import {
  breadcrumbParent,
  categoryTitle,
  pageIdentity,
  productCategories,
  productFacts,
  readFacts,
  shelfLinks,
} from '../src/commerce/projection-facts.ts';
import { catalog } from '../src/commerce/reads.ts';
import { extractPageFacts } from '../src/site-health/analysis/facts.ts';
import { record } from '../src/db/json.ts';
import { drainWorkspace } from './analytics-drain.ts';
import { commerceFixture, freezeCommerceContext, importCatalog } from './commerce-support.ts';
import { storedFacts } from './site-health-fixtures.ts';
import { enqueue } from './referral-fixtures.ts';
import { asOwner, testDatabase } from './support.ts';

const db = testDatabase();
type Seed = {
  workspaceId: string;
  projectId: string;
  userId: string;
  crawlId: string;
  analyses: string[];
  tasks: string[];
};
const seeds: Seed[] = [];
async function seed() {
  const value = await commerceFixture<Omit<Seed, 'tasks'>>('seed');
  const tasks = await projectionTasks(value);
  const seeded = { ...value, tasks: tasks.map((task) => task.id) };
  seeds.push(seeded);
  return seeded;
}
async function projectionTasks(scope: Omit<Seed, 'tasks'>) {
  await enqueueCatalogProjection(db, scope, scope.crawlId);
  return db
    .selectFrom('analytics_tasks')
    .selectAll()
    .where('workspace_id', '=', scope.workspaceId)
    .where('task_kind', '=', 'commerce_catalog_projection')
    .execute();
}
async function businessContext(scope: Omit<Seed, 'tasks'>, context: Record<string, unknown>) {
  await db
    .updateTable('brand_profiles')
    .set({ business_context: JSON.stringify(context) })
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .execute();
}
afterAll(async () => {
  for (const s of seeds) {
    await db.deleteFrom('workspaces').where('id', '=', s.workspaceId).execute();
    await db.deleteFrom('users').where('id', '=', s.userId).execute();
  }
  await db.destroy();
});

function storedProducts(scope: Omit<Seed, 'tasks'>) {
  return db
    .selectFrom('commerce_products')
    .select(['id', 'name', 'price', 'canonical_url', 'field_sources'])
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .orderBy('name')
    .execute();
}
function storedCategory(scope: Omit<Seed, 'tasks'>, id: string) {
  return db
    .selectFrom('commerce_categories')
    .select(['name', 'canonical_url'])
    .where('workspace_id', '=', scope.workspaceId)
    .where('id', '=', id)
    .executeTakeFirstOrThrow();
}

const context = { db, maxAttempts: 3, checkCancelled: async () => {} };
async function execute(taskId: string) {
  const task = await db
    .selectFrom('analytics_tasks')
    .selectAll()
    .where('id', '=', taskId)
    .executeTakeFirstOrThrow();
  await projectCatalog(task, context);
}

describe('catalog projection PostgreSQL boundary', () => {
  it('queues one projection per crawl only for a catalog-selling business model', async () => {
    const scope = await commerceFixture<Omit<Seed, 'tasks'>>('seed');
    seeds.push({ ...scope, tasks: [] });
    await businessContext(scope, { business_model: 'b2b_saas' });
    expect(await projectionTasks(scope)).toEqual([]);
    await businessContext(scope, {
      business_model: 'b2b_saas',
      secondary_business_models: ['retail'],
    });
    await projectionTasks(scope);
    const tasks = await projectionTasks(scope);
    expect(tasks.map((task) => task.payload)).toEqual([{ crawl_id: scope.crawlId }]);
  }, 20_000);
  it('links the crawl shelf to its product in one pass, preserving evidence on retry', async () => {
    const s = await seed();
    const [task] = s.tasks;
    await execute(task!);
    await Promise.all([execute(task!), execute(task!)]);
    const result = await catalog(db, s);
    expect(result.products).toHaveLength(1);
    expect(result.products[0]).toMatchObject({
      name: 'Widget',
      canonical_url: 'https://example.com/products/widget',
    });
    const [stored] = await storedProducts(s);
    expect(stored).toMatchObject({ name: 'Widget', price: '12.50' });
    const tools = result.categories.find((row) => row.name === 'Tools')!;
    expect(tools.product_count).toBe(1);
    expect(result.products[0]!.category_ids).toEqual([tools.id]);
    const evidence = await db
      .selectFrom('commerce_product_observations')
      .selectAll()
      .where('workspace_id', '=', s.workspaceId)
      .execute();
    expect(evidence).toHaveLength(1);
    expect(evidence[0]).toMatchObject({
      source_analysis_id: s.analyses[1],
      projector_version: policy.commerce.projector_version,
    });
    expect(record(stored!.field_sources).price).toMatchObject({
      source_id: s.analyses[1],
      artifact_id: evidence[0]!.source_artifact_id,
      evidence_path: 'structured_data.product.price',
    });
    await db
      .updateTable('analytics_tasks')
      .set({ status: 'succeeded' })
      .where('workspace_id', '=', s.workspaceId)
      .execute();
  }, 20_000);
  it('claims queued projections, honors CSV priority in a race, and leaves non-analytics work to its owner', async () => {
    const s = await seed();
    const otherTask = await enqueue(db, {
      ...s,
      kind: 'brand_discovery',
      payload: {},
    });
    await Promise.all([
      drainWorkspace(db, s.workspaceId, { owner: 'commerce-ts-test' }),
      importCatalog(
        db,
        s,
        'link,title,price,brand\nhttps://example.com/products/widget,Edited,44,Acme\n',
      ),
    ]);
    const result = await catalog(db, s);
    expect(await storedProducts(s)).toMatchObject([{ name: 'Edited', price: '44.00' }]);
    const tasks = await db
      .selectFrom('analytics_tasks')
      .selectAll()
      .where('workspace_id', '=', s.workspaceId)
      .execute();
    expect(
      tasks
        .filter((row) => row.task_kind === 'commerce_catalog_projection')
        .map((row) => row.status),
    ).toEqual(['succeeded']);
    expect(tasks.find((row) => row.id === otherTask)!.status).toBe('queued');
    const id = result.categories.find((row) => row.name === 'Tools')!.id;
    const seeded = await commerceFixture<{ promptId: string }>(
      'prompt',
      s.workspaceId,
      s.projectId,
      id,
      'category',
    );
    await db
      .updateTable('commerce_prompt_targets')
      .set({ approved_at: new Date() })
      .where('prompt_id', '=', seeded.promptId)
      .execute();
    const frozen = await freezeCommerceContext(db, s, [seeded.promptId]);
    expect(frozen.targets[0]!.products[0]).toMatchObject({
      price: 44,
      field_sources: { name: { kind: 'csv' } },
    });
  }, 20_000);
  it('projects a shelf onto the category owning its name when another row holds its URL', async () => {
    const s = await seed();
    await importCatalog(
      db,
      s,
      'link,title,sku,category,brand\nhttps://example.com/p/x,X,X1,tools,Acme\n',
    );
    const stale = randomUUID();
    await db
      .insertInto('commerce_categories')
      .values({
        id: stale,
        workspace_id: s.workspaceId,
        project_id: s.projectId,
        name: 'Old tools',
        normalized_name: 'old tools',
        role: 'unknown',
        canonical_url: 'https://example.com/collections/tools',
        field_sources: '{}',
        source_analysis_id: null,
        projector_version: '',
        created_at: new Date(),
        updated_at: new Date(),
      })
      .execute();
    for (const task of s.tasks) await execute(task);
    const result = await catalog(db, s);
    const tools = result.categories.find((row) => row.name === 'Tools')!;
    expect(await storedCategory(s, tools.id)).toMatchObject({
      canonical_url: 'https://example.com/collections/tools',
    });
    expect(result.categories.find((row) => row.id === stale)!.name).toBe('Old tools');
    const widget = result.products.find((row) => row.name === 'Widget')!;
    expect(widget.category_ids).toEqual([tools.id]);
    await db
      .updateTable('analytics_tasks')
      .set({ status: 'succeeded' })
      .where('workspace_id', '=', s.workspaceId)
      .execute();
  }, 20_000);
  it('projects a shelf onto the category holding its URL when no category owns its name', async () => {
    const s = await seed();
    const held = randomUUID();
    await db
      .insertInto('commerce_categories')
      .values({
        id: held,
        workspace_id: s.workspaceId,
        project_id: s.projectId,
        name: 'Old tools',
        normalized_name: 'old tools',
        role: 'unknown',
        canonical_url: 'https://example.com/collections/tools',
        field_sources: '{}',
        source_analysis_id: null,
        projector_version: '',
        created_at: new Date(),
        updated_at: new Date(),
      })
      .execute();
    for (const task of s.tasks) await execute(task);
    expect(await storedCategory(s, held)).toEqual({
      name: 'Tools',
      canonical_url: 'https://example.com/collections/tools',
    });
    await db
      .updateTable('analytics_tasks')
      .set({ status: 'succeeded' })
      .where('workspace_id', '=', s.workspaceId)
      .execute();
  }, 20_000);
  it('keeps edited fields and an edited category set over later crawl evidence', async () => {
    const s = await seed();
    const imported = await importCatalog(
      db,
      s,
      'link,title,brand\nhttps://example.com/products/widget,Imported,Acme\n',
    );
    const id = imported.row_outcomes[0]!.product_id!;
    await editProduct(db, s, id, { name: 'Gadget', categories: ['Gear'] });
    for (const task of s.tasks) await execute(task);
    expect(await storedProducts(s)).toMatchObject([{ name: 'Gadget', price: '12.50' }]);
    const result = await catalog(db, s);
    const gear = result.categories.find((row) => row.name === 'Gear')!;
    expect(result.products.map((row) => [row.name, row.category_ids])).toEqual([
      ['Gadget', [gear.id]],
    ]);
    await db
      .updateTable('analytics_tasks')
      .set({ status: 'succeeded' })
      .where('workspace_id', '=', s.workspaceId)
      .execute();
  }, 20_000);
  it('rejects foreign source evidence and does not create catalog rows', async () => {
    const own = await seed();
    const foreign = await seed();
    const task = await db
      .selectFrom('analytics_tasks')
      .selectAll()
      .where('id', '=', own.tasks[0]!)
      .executeTakeFirstOrThrow();
    await expect(
      projectCatalog({ ...task, payload: { crawl_id: foreign.crawlId } }, context),
    ).rejects.toMatchObject({ code: 'commerce_source_missing' });
    expect((await catalog(db, own)).products).toEqual([]);
    for (const s of [own, foreign])
      await db
        .updateTable('analytics_tasks')
        .set({ status: 'cancelled' })
        .where('workspace_id', '=', s.workspaceId)
        .execute();
  }, 20_000);
});

describe('catalog grain', () => {
  it('merges the colour and size pages of one product by base name, with every page, a price range and the project brand, and no hidden page', async () => {
    const product = (path: string, title: string, price: string, currency = 'USD') => ({
      url: `https://example.com/products/${path}`,
      kind: 'product',
      facts: {
        canonical_url: `https://example.com/products/${path}`,
        headings: { h1_texts: [title] },
        structured_data: { product: { name: [title], price: [price], price_currency: [currency] } },
      },
    });
    const noindex = (page: ReturnType<typeof product>) => ({
      ...page,
      facts: { ...page.facts, robots: { noindex: true } },
    });
    const pages = [
      product('mens-tree-runner', "Men's Tree Runner - Navy Night (White Sole) - Size 8", '98'),
      product(
        'mens-tree-runner-natural-black',
        "Men's Tree Runner - Natural Black - Size 10",
        '110',
      ),
      product('mens-wool-runner', "Men's Wool Runner - Grey", '120'),
      product('mens-tree-runner-red', "Men's Tree Runner - Red - Size 9", '90', 'EUR'),
      product('mens-wool-runner-old', "Men's Wool Runner (old DO NOT use) - Grey", '60'),
      product('mens-tree-runner-pdp-test', "Men's Tree Runner [HIDE] - Size 8", '5'),
      noindex(product('mens-tree-runner-gift', "Men's Tree Runner - Gift - Size 8", '1')),
      {
        url: 'https://example.com/collections/mens',
        kind: 'category',
        facts: {
          canonical_url: 'https://example.com/collections/mens',
          headings: { h1_texts: ["Men's shoes"] },
          links: {
            anchors: [{ region: 'main', url: '/products/mens-tree-runner-natural-black' }],
          },
        },
      },
    ];
    const value = await commerceFixture<Omit<Seed, 'tasks'>>('pages', JSON.stringify(pages));
    const s = { ...value, tasks: (await projectionTasks(value)).map((task) => task.id) };
    seeds.push(s);
    await db
      .updateTable('projects')
      .set({ brand_name: 'Allbirds' })
      .where('workspace_id', '=', s.workspaceId)
      .where('id', '=', s.projectId)
      .execute();
    for (const task of s.tasks) await execute(task);
    const rows = await db
      .selectFrom('commerce_products')
      .select(['name', 'brand', 'price', 'price_max', 'currency', 'canonical_url', 'variants'])
      .where('workspace_id', '=', s.workspaceId)
      .where('project_id', '=', s.projectId)
      .orderBy('name')
      .orderBy('price')
      .execute();
    expect(
      rows.map((row) => [
        row.name,
        row.brand,
        row.price,
        row.price_max,
        row.currency,
        row.canonical_url,
      ]),
    ).toEqual([
      [
        "Men's Tree Runner",
        'Allbirds',
        '90.00',
        null,
        'EUR',
        'https://example.com/products/mens-tree-runner-red',
      ],
      [
        "Men's Tree Runner",
        'Allbirds',
        '98.00',
        '110.00',
        'USD',
        'https://example.com/products/mens-tree-runner',
      ],
      [
        "Men's Wool Runner",
        'Allbirds',
        '120.00',
        null,
        'USD',
        'https://example.com/products/mens-wool-runner',
      ],
    ]);
    expect(rows[1]!.variants).toEqual([
      {
        title: "Men's Tree Runner - Navy Night (White Sole) - Size 8",
        sku: '',
        gtin: '',
        price: 98,
        url: 'https://example.com/products/mens-tree-runner',
        price_max: null,
        list_price: null,
        group_id: '',
        image_url: '',
      },
      {
        title: "Men's Tree Runner - Natural Black - Size 10",
        sku: '',
        gtin: '',
        price: 110,
        url: 'https://example.com/products/mens-tree-runner-natural-black',
        price_max: null,
        list_price: null,
        group_id: '',
        image_url: '',
      },
    ]);
    const shelf = (await catalog(db, s)).categories.find((row) => row.name === "Men's shoes")!;
    expect(shelf.product_count).toBe(1);
  });
});

describe('catalog projection outcomes', () => {
  it('skips an unidentifiable product page and keeps uncategorized products without a sentinel category', async () => {
    const sold = await seed();
    const artifact = await db
      .selectFrom('site_page_analyses')
      .select('artifact_id')
      .where('id', '=', sold.analyses[1]!)
      .executeTakeFirstOrThrow();
    await asOwner((owner) =>
      owner
        .updateTable('site_fetch_artifacts')
        .set({
          normalized_facts: sql`jsonb_set(normalized_facts, '{structured_data}', ${JSON.stringify(
            storedFacts().structured_data,
          )}::jsonb)`,
        })
        .where('id', '=', artifact.artifact_id)
        .execute(),
    );
    for (const task of sold.tasks) await execute(task);
    const soldCatalog = await catalog(db, sold);
    expect(soldCatalog.products).toEqual([]);
    expect(soldCatalog.categories.map((row) => row.name)).toEqual(['Tools']);

    const lone = await seed();
    await db
      .updateTable('site_page_analyses')
      .set({ is_current: false })
      .where('workspace_id', '=', lone.workspaceId)
      .where('id', '=', lone.analyses[0]!)
      .execute();
    for (const task of lone.tasks) await execute(task);
    const loneCatalog = await catalog(db, lone);
    expect(loneCatalog.products.map((row) => [row.name, row.category_ids])).toEqual([
      ['Widget', []],
    ]);
    expect(
      await db
        .selectFrom('commerce_categories')
        .select('name')
        .where('workspace_id', '=', lone.workspaceId)
        .execute(),
    ).toEqual([]);
    for (const s of [sold, lone])
      await db
        .updateTable('analytics_tasks')
        .set({ status: 'succeeded' })
        .where('workspace_id', '=', s.workspaceId)
        .execute();
  }, 20_000);
  it("reports live projections, then only the latest crawl's failures", async () => {
    const s = await seed();
    expect((await catalog(db, s)).projection).toEqual({
      applicability: 'applicable',
      in_flight: 1,
      failed: 0,
    });
    await db
      .updateTable('analytics_tasks')
      .set({ status: 'failed' })
      .where('id', '=', s.tasks[0]!)
      .execute();
    expect((await catalog(db, s)).projection).toEqual({
      applicability: 'applicable',
      in_flight: 0,
      failed: 1,
    });
    await enqueueCatalogProjection(db, s, randomUUID());
    expect((await catalog(db, s)).projection).toEqual({
      applicability: 'applicable',
      in_flight: 1,
      failed: 0,
    });
    await businessContext(s, { business_model: 'b2b_saas' });
    expect((await catalog(db, s)).projection.applicability).toBe('not_applicable');
    await businessContext(s, {});
    expect((await catalog(db, s)).projection.applicability).toBe('unknown');
    await businessContext(s, { business_model: 'subscription_box' });
    expect((await catalog(db, s)).projection.applicability).toBe('unknown');
  }, 20_000);
});

const stored = (override: Record<string, unknown>) => readFacts(storedFacts(override));
const crawledImages = (head: string, body = '') => {
  const url = 'https://shop.example.com/products/trail-shoe';
  const html = `<html><head><title>Trail Shoe</title>${head}</head><body><main><h1>Trail Shoe</h1>${body}</main></body></html>`;
  const page = extractPageFacts(Buffer.from(html), {
    finalUrl: url,
    contentType: 'text/html',
    statusCode: 200,
  });
  return productFacts(readFacts(JSON.parse(JSON.stringify(page))), url).values.image_count;
};
const productJsonLd = (image?: unknown) =>
  `<script type="application/ld+json">${JSON.stringify({
    '@type': 'Product',
    name: 'Trail Shoe',
    sku: 'TS-1',
    ...(image === undefined ? {} : { image }),
  })}</script>`;

describe('projection decisions over stored facts', () => {
  it('trusts canonical declarations only on the delivered site and resolves relative declarations after redirects', () => {
    const base = 'https://shop.example.com/collections/all/products/widget?variant=1';
    expect(pageIdentity(stored({ canonical_url: '/products/widget' }), base)).toBe(
      'https://shop.example.com/products/widget',
    );
    expect(pageIdentity(stored({ canonical_url: 'https://attacker.example.net/p' }), base)).toBe(
      'https://shop.example.com/collections/all/products/widget',
    );
    expect(
      pageIdentity(
        stored({ canonical_url: 'https://other.myshopify.com/products/widget' }),
        'https://mine.myshopify.com/products/widget',
      ),
    ).toBe('https://mine.myshopify.com/products/widget');
    expect(
      pageIdentity(stored({ canonical_url: './widget' }), 'https://shop.example.com/products/old'),
    ).toBe('https://shop.example.com/products/widget');
  });
  it("links shelves and products in Site Health's URL identity across escapes and repeated keys", () => {
    const base = 'https://shop.example.com/collections/tools';
    const facts = stored({
      commerce: {
        product_cards: [
          { title: 'Widget', url: '/products/%7ewidget?b=2&a=1&a=0' },
          {
            title: 'Widget',
            url: 'https://shop.example.com/products/~widget?a=0&b=2&a=1&utm_source=x',
          },
        ],
      },
    });
    expect(shelfLinks(facts, base)).toEqual([
      'https://shop.example.com/products/~widget?a=0&a=1&b=2',
    ]);
    expect(pageIdentity(stored({ canonical_url: '/products/%7Ewidget?a=1&a=0' }), base)).toBe(
      'https://shop.example.com/products/~widget?a=0&a=1',
    );
  });
  it.each(['from $29.99', 'up to $40', '$40 $20', 'Save 20%', '$1,23,4'])(
    'does not invent product identity from an ambiguous price: %s',
    (visible) => {
      const projected = productFacts(
        stored({ title: 'Collection', commerce: { visible_price: visible } }),
        'https://shop.example.com/c',
      );
      expect(projected.identified).toBe(false);
      expect(projected.values.price).toBeNull();
    },
  );
  it.each([
    ['$59.', 59, ''],
    ['$129.99,', 129.99, ''],
    [`1${String.fromCodePoint(0x202f)}299,50${String.fromCodePoint(0xa0)}€`, 1299.5, 'EUR'],
    ['EUR 1’299.–', 1299, 'EUR'],
    ['₹12,34,567', 1234567, 'INR'],
  ])('reads the visible price %j', (visible, price, currency) => {
    const projected = productFacts(
      stored({ title: 'Widget', commerce: { visible_price: visible } }),
      'https://shop.example.com/p',
    );
    expect([projected.values.price, projected.values.currency]).toEqual([price, currency]);
  });
  it('uses structured prices before visible prices and rejects invalid stored facts', () => {
    const projected = productFacts(
      stored({
        title: 'Widget',
        structured_data: { product: { price: ['12.50'], price_currency: ['USD'] } },
        commerce: { visible_price: '$99.99' },
      }),
      'https://shop.example.com/p',
    );
    expect(projected.values).toMatchObject({
      price: 12.5,
      currency: 'USD',
      attributes: {},
      image_count: null,
    });
    expect(
      productFacts(
        stored({ title: 'Widget', commerce: { visible_price: '€1.299,50' } }),
        'https://shop.example.com/p',
      ).values.price,
    ).toBe(1299.5);
    expect(
      productFacts(
        stored({
          title: 'Collection',
          commerce: { visible_price: '$50', visible_price_context: 'free shipping over $50' },
        }),
        'https://shop.example.com/c',
      ).identified,
    ).toBe(false);
    expect(() => readFacts({ commerce: [] })).toThrow();
  });
  it('stores a structured description as plain text, not its HTML', () => {
    const described = (description: string, meta_description = 'Meta text') =>
      productFacts(
        stored({
          title: 'Ride 19',
          meta_description,
          structured_data: { product: { name: ['Ride 19'], description: [description] } },
        }),
        'https://shop.example.com/p',
      ).values.description;
    expect(described('&lt;p&gt;Meet the 586i&lt;/p&gt;')).toBe('Meet the 586i');
    expect(described('', '<p>Meet the 586i</p>')).toBe('Meet the 586i');
    expect(described('', '&lt;p&gt;Meet the 586i&lt;/p&gt;')).toBe('Meet the 586i');
    expect(described('<p>The new Ride 19 is <b>softer</b> &amp; lighter.</p>')).toBe(
      'The new Ride 19 is softer & lighter.',
    );
    expect(described('<p> </p>')).toBe('Meta text');
  });
  it("names a product after its page heading, never after the brand alone, and gives it the project's brand", () => {
    const named = (name: string, h1: string, brand = '') =>
      productFacts(
        stored({
          title: `${name} | Store`,
          headings: { h1_texts: h1 ? [h1] : [] },
          structured_data: { product: { name: [name], brand: brand ? [brand] : [], sku: ['S1'] } },
        }),
        'https://ridge.example/products/p',
        'ridge',
      ).values;
    expect(
      named('Ridge - Tracker Card (3-Pack)', 'Ridge Tracker Card', 'The Ridge Wallet'),
    ).toMatchObject({ name: 'Ridge Tracker Card', brand: 'ridge' });
    expect(named('Ridge - Tracker Card (3-Pack)', '')).toMatchObject({
      name: 'Ridge Tracker Card (3-Pack)',
    });
    expect(named('Ridge Wallet - Slate - Cash Strap', 'Ridge Wallet').name).toBe('Ridge Wallet');
    expect(named('Money Clip - Black', 'Free shipping on every order').name).toBe('Money Clip');
    expect(named('Ridge Wallet - Slate', 'Ridge Wallet - Slate').name).toBe('Ridge Wallet');
    expect(named('&lt;b&gt;586i Leather&lt;/b&gt;', '').name).toBe('586i Leather');
    expect(named('Ridge Wallet - Slate', 'Ridge').name).toBe('Ridge Wallet');
    expect(named('Bed Cover (Set of 6 - Filled inside) - Blue', '').name).toBe(
      'Bed Cover (Set of 6 - Filled inside)',
    );
  });
  it('projects the distinct images a crawled Product lists, and unknown when it lists none', () => {
    expect(
      crawledImages(
        productJsonLd([
          'https://shop.example.com/a.jpg',
          { '@type': 'ImageObject', contentUrl: 'https://shop.example.com/b.jpg' },
          { '@type': 'ImageObject', url: 'https://shop.example.com/a.jpg' },
        ]),
      ),
    ).toBe(2);
    expect(
      crawledImages(
        '',
        '<div itemscope itemtype="https://schema.org/Product"><span itemprop="name">Trail Shoe</span><meta itemprop="sku" content="TS-1"><img itemprop="image" src="/a.jpg"><img itemprop="image" src="/b.jpg"></div>',
      ),
    ).toBe(2);
    expect(
      crawledImages(
        productJsonLd(['https://shop.example.com/a.jpg']),
        '<div itemscope itemtype="https://schema.org/Product"><meta itemprop="sku" content="TS-1"><img itemprop="image" src="/c.jpg"><img itemprop="image" src="/a.jpg"></div>',
      ),
    ).toBe(2);
    expect(crawledImages(productJsonLd([]))).toBeNull();
    expect(crawledImages(productJsonLd())).toBeNull();
  });
  it.each([
    ['a misshapen price', { commerce: { visible_price: 12.5 } }],
    ['a missing product property', { structured_data: { product: { sku: undefined } } }],
    ['a card without a title', { commerce: { product_cards: [{ url: '/products/w' }] } }],
  ])('rejects stored facts with %s instead of defaulting it', (_label, override) => {
    const facts = JSON.parse(JSON.stringify(storedFacts(override)));
    expect(() => readFacts(facts)).toThrow();
  });
  it('takes meaningful category names and keeps a linked ancestor leaf but drops product and index crumbs', () => {
    const facts = stored({
      title: 'Dresses | Brand',
      commerce: {
        breadcrumbs: ['Home', '/', 'Categories', '/', 'Dresses'],
        breadcrumb_links: [{ title: 'Dresses', url: '/collections/dresses' }],
      },
    });
    expect(categoryTitle(facts, '')).toBe('Dresses');
    expect(productCategories(facts, 'https://shop.example.com/products/dress', []).names).toEqual([
      'Dresses',
    ]);
    expect(
      productCategories(
        stored({ commerce: { breadcrumbs: ['Home', '/', 'Dresses', '/', 'Linen dress'] } }),
        'https://shop.example.com/products/dress',
        [],
      ).names,
    ).toEqual(['Dresses']);
    expect(
      productCategories(
        stored({ commerce: { breadcrumbs: ['Home', 'Women', 'Dresses', 'Linen dress'] } }),
        'https://shop.example.com/products/dress',
        [],
      ).path,
    ).toEqual(['Women', 'Dresses']);
    expect(
      breadcrumbParent(
        stored({ commerce: { breadcrumbs: ['Home', 'Shop all', 'Women', 'Dresses'] } }),
        'Dresses',
      ),
    ).toBe('Women');
    expect(breadcrumbParent(stored({ commerce: { breadcrumbs: ['Dresses'] } }), 'Dresses')).toBe(
      '',
    );
    expect(
      categoryTitle(
        stored({ commerce: { breadcrumbs: ['/', '»'] }, headings: { h1_texts: ['Tools'] } }),
        '',
      ),
    ).toBe('Tools');
    expect(
      categoryTitle(
        stored({
          commerce: { breadcrumbs: ['Tools', 'Shop all', 'Uncategorized'] },
          headings: { h1_texts: ['Shop all'] },
        }),
        '',
      ),
    ).toBe('Tools');
  });
});

describe('crawl shelves', () => {
  it('links the products of every page that projects onto one category', async () => {
    const page = (path: string, kind: 'product' | 'category', facts: Record<string, unknown>) => ({
      url: `https://example.com/${path}`,
      kind,
      facts: { canonical_url: `https://example.com/${path}`, ...facts },
    });
    const product = (path: string, title: string) =>
      page(`products/${path}`, 'product', {
        headings: { h1_texts: [title] },
        structured_data: { product: { sku: [path], price: ['10'], price_currency: ['USD'] } },
      });
    const shelf = (path: string, listed: string) =>
      page(`collections/${path}`, 'category', {
        headings: { h1_texts: ['Tools'] },
        links: { anchors: [{ region: 'main', url: `/products/${listed}` }] },
      });
    const pages = [
      product('hammer', 'Hammer'),
      product('saw', 'Saw'),
      shelf('tools', 'hammer'),
      shelf('tools-sale', 'saw'),
    ];
    const value = await commerceFixture<Omit<Seed, 'tasks'>>('pages', JSON.stringify(pages));
    const s = { ...value, tasks: (await projectionTasks(value)).map((task) => task.id) };
    seeds.push(s);
    for (const task of s.tasks) await execute(task);
    const result = await catalog(db, s);
    const tools = result.categories.find((row) => row.name === 'Tools')!;
    expect(tools.product_count).toBe(2);
  });
});
