import { randomUUID } from 'node:crypto';
import type {
  CommerceProductDetail,
  CommerceProductList as CommerceProductPage,
} from '@citeladder/contracts/commerce-suite';
import type { Updateable } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { CommerceRecommendationObservations } from '../src/generated/db-schema.ts';

import { createApp } from '../src/app.ts';
import { auditRuntime } from '../src/audits/config.ts';
import { importCatalog } from './commerce-support.ts';
import { auditTenant } from './audit-fixtures.ts';
import { addCompetitor, recordAnswer, type AnswerEvidence } from './commerce-answer-fixtures.ts';
import { TEST_SESSION_COOKIE, asOwner, sessionToken, testConfig, testDatabase } from './support.ts';
import { VisibilityFixtures } from './visibility-fixtures.ts';

const db = testDatabase(),
  fixtures = new VisibilityFixtures(db),
  runtime = { ...auditRuntime({}), activeLimit: 10 },
  config = testConfig(),
  app = createApp(config, db);
const tasks: string[] = [];

type Tenant = Awaited<ReturnType<typeof auditTenant>>;
const CATALOG = [
  'link,title,brand,price,currency,category',
  'https://shop.example/products/road,Acme Road Runner,Acme,120,USD,Road',
  'https://shop.example/products/trail,Acme Trail Climber,Acme,,,Trail',
].join('\n');

async function answer(t: Tenant, text: string, evidence?: AnswerEvidence): Promise<string> {
  const { taskId } = await recordAnswer(db, t, text, {
    runtime,
    worker: 'products-worker',
    evidence,
  });
  tasks.push(taskId);
  return taskId;
}

type ObservationFields = Updateable<CommerceRecommendationObservations>;
async function observe(task: string, product: string, values: ObservationFields) {
  await asOwner((owner) =>
    owner
      .updateTable('commerce_recommendation_observations')
      .set(values)
      .where('task_id', '=', task)
      .where('observed_product', '=', product)
      .execute(),
  );
}

const quote = (task: string, product: string, price: string, currency: string, host: string) =>
  observe(task, product, {
    observed_price: price,
    observed_currency: currency,
    merchant_domain: host,
  });

async function read(t: Tenant, query = '', workspace = t.workspaceId) {
  const token = await sessionToken({ sub: t.userId, ver: 0 });
  const response = await app.request(
    `/api/v1/projects/${t.projectId}/commerce/products${query ? `?${query}` : ''}`,
    {
      headers: {
        'x-workspace-id': workspace,
        cookie: `${TEST_SESSION_COOKIE}=${token}`,
      },
    },
  );
  return { status: response.status, body: (await response.json()) as CommerceProductPage };
}

const summary = (page: CommerceProductPage) =>
  page.items.map((row) => [
    row.name,
    row.kind,
    row.appearances,
    row.visibility,
    row.win_rate,
    row.position,
  ]);

let t: Tenant;
let foreign: Tenant;
let trailCategory: string;
let first: string, second: string, third: string;

beforeAll(async () => {
  t = await auditTenant(db, fixtures);
  foreign = await auditTenant(db, fixtures);
  for (const tenant of [t, foreign])
    await importCatalog(
      db,
      { workspaceId: tenant.workspaceId, projectId: tenant.projectId },
      CATALOG,
    );
  await addCompetitor(db, t, 'Rival Pacer');
  await addCompetitor(db, t, 'Zoom Glide', { state: 'pending', source: 'ai_observed' });
  await addCompetitor(db, t, 'Dropped Dash', { state: 'rejected', source: 'ai_observed' });
  await addCompetitor(db, t, 'Unreviewed Racer', { state: 'pending' });

  first = await answer(
    t,
    '1. Acme Road Runner for daily miles\n2. Rival Pacer for tempo days\n3. Acme Trail Climber for rocky trails',
    {
      citations: [{ url: 'https://reviews.example/best-road', title: 'Best road shoes' }],
      queries: ['best road running shoes'],
    },
  );
  second = await answer(t, '1. Rival Pacer is the best value\n2. Acme Road Runner close behind');
  third = await answer(t, '1. Acme Road Runner for long road runs');
  await answer(t, 'Most runners should get a gait analysis before buying anything new.');
  await answer(foreign, '1. Acme Road Runner for daily miles');
  await db
    .updateTable('audit_tasks')
    .set({ logical_engine: 'gemini' })
    .where('id', '=', second)
    .execute();
  await db
    .updateTable('audit_tasks')
    .set({ completed_at: new Date(Date.now() - 40 * 86_400_000) })
    .where('id', '=', third)
    .execute();
  await quote(first, 'Acme Road Runner', '110', 'USD', 'runnerstore.com');
  await quote(second, 'Acme Road Runner', '130', 'USD', 'runnerstore.com');
  await quote(third, 'Acme Road Runner', '99', 'EUR', 'shoes.example.eu');
  await quote(second, 'Rival Pacer', '95', 'USD', 'pacer.example');
  await observe(first, 'Acme Road Runner', { observed_rating: '4.6', observed_review_count: 100 });
  await observe(first, 'Acme Road Runner', { observed_merchant_name: 'Runner Store' });
  await observe(second, 'Acme Road Runner', { observed_rating: '4.8', observed_review_count: 537 });
  await observe(second, 'Acme Road Runner', { observed_merchant_name: 'runnerstore.com' });
  await observe(third, 'Acme Road Runner', { observed_rating: '4.9' });
  await observe(second, 'Rival Pacer', { observed_rating: '4.5', observed_review_count: 20 });
  await observe(first, 'Acme Trail Climber', {
    merchant_domain: 'youtube.com',
    parser_version: 'commerce-recommendation-parser-2',
  });
  trailCategory = (
    await db
      .selectFrom('commerce_categories')
      .select('id')
      .where('workspace_id', '=', t.workspaceId)
      .where('name', '=', 'Trail')
      .executeTakeFirstOrThrow()
  ).id;
});

afterAll(async () => {
  if (tasks.length) {
    await db.deleteFrom('execution_cost_projections').where('task_id', 'in', tasks).execute();
    await asOwner((owner) =>
      owner.deleteFrom('provider_attempts').where('task_id', 'in', tasks).execute(),
    );
  }
  await fixtures.cleanup();
  await db.destroy();
});

describe('Products table read', () => {
  it('reads each catalog product’s metrics over every answer in the window', async () => {
    const { status, body } = await read(t, 'window=90');
    expect(status).toBe(200);
    expect(body).toMatchObject({ window_days: 90, executions: 4, total: 2, next_cursor: null });
    expect(summary(body)).toEqual([
      ['Acme Road Runner', 'owned', 3, 0.75, 2 / 3, 4 / 3],
      ['Acme Trail Climber', 'owned', 1, 0.25, 0, 3],
    ]);
    const [road, trail] = body.items;
    expect(road!.mentioned_price).toEqual({
      median: 120,
      currency: 'USD',
      quoted: 2,
      other_currency: 1,
    });
    expect(road!.catalog_price).toEqual({ min: 120, max: 120, list: null, currency: 'USD' });
    expect(road!.rating).toEqual({ median: 4.8, reviews: 537 });
    expect(road!.merchants).toEqual([
      { name: 'Runner Store', domain: 'runnerstore.com', count: 2 },
      { name: 'shoes.example.eu', domain: 'shoes.example.eu', count: 1 },
    ]);
    expect(road!.feed).toEqual({
      gtin: false,
      brand: true,
      description_chars: 0,
      category_depth: 1,
      image_count: null,
    });
    expect(trail).toMatchObject({
      category_ids: [trailCategory],
      catalog_price: null,
      rating: { median: null, reviews: null },
      merchants: [],
    });
  });

  it('counts a quote of unknown currency apart from the median', async () => {
    const roadIn = async (currency: string) => {
      await quote(third, 'Acme Road Runner', '99', currency, 'shoes.example.eu');
      const { body } = await read(t, 'window=90');
      return body.items.find((row) => row.name === 'Acme Road Runner')!.mentioned_price;
    };
    try {
      for (const currency of ['', 'GBP'])
        expect(await roadIn(currency)).toEqual({
          median: 120,
          currency: 'USD',
          quoted: 2,
          other_currency: 1,
        });
      await quote(first, 'Acme Trail Climber', '140', '', 'youtube.com');
      const [, trail] = (await read(t, 'window=90')).body.items;
      expect(trail!.mentioned_price).toMatchObject({ median: null, quoted: 0, other_currency: 1 });
    } finally {
      await quote(third, 'Acme Road Runner', '99', 'EUR', 'shoes.example.eu');
      await observe(first, 'Acme Trail Climber', { observed_price: null, observed_currency: '' });
    }
  });

  it('adds approved and AI-observed competitors under All products', async () => {
    const { body } = await read(t, 'window=90&source=all');
    expect(summary(body)).toEqual([
      ['Acme Road Runner', 'owned', 3, 0.75, 2 / 3, 4 / 3],
      ['Rival Pacer', 'approved_competitor', 2, 0.5, 0.5, 1.5],
      ['Acme Trail Climber', 'owned', 1, 0.25, 0, 3],
      ['Zoom Glide', 'ai_observed_competitor', 0, 0, null, null],
    ]);
    expect(body.items.map((row) => row.feed === null)).toEqual([false, true, false, true]);
    const pacerUrl = 'https://rival.example/products/rival-pacer';
    const pacer = { name: 'Rival Pacer', brand: 'Rival', website_url: pacerUrl };
    const owned = (name: string) => ({ name, brand: 'Acme', website_url: expect.any(String) });
    const road = owned('Acme Road Runner');
    const trail = owned('Acme Trail Climber');
    const searched = (reported: number) => ({
      top: 'best road running shoes',
      total: 1,
      reported,
    });
    expect(
      body.items.map(({ competing, fan_out }) => ({
        products: competing.products.map(({ name, brand, website_url }) => ({
          name,
          brand,
          website_url,
        })),
        product_count: competing.product_count,
        brands: competing.brands,
        brand_count: competing.brand_count,
        fan_out,
      })),
    ).toEqual([
      {
        products: [pacer],
        product_count: 1,
        brands: [{ brand: 'Rival', share: 2 / 3, website_url: pacerUrl }],
        brand_count: 1,
        fan_out: searched(3),
      },
      {
        products: [road, trail],
        product_count: 2,
        brands: [{ brand: 'Acme', share: 1, website_url: expect.any(String) }],
        brand_count: 1,
        fan_out: searched(2),
      },
      {
        products: [pacer],
        product_count: 1,
        brands: [{ brand: 'Rival', share: 1, website_url: pacerUrl }],
        brand_count: 1,
        fan_out: searched(1),
      },
      {
        products: [],
        product_count: 0,
        brands: [],
        brand_count: 0,
        fan_out: { top: null, total: 0, reported: 0 },
      },
    ]);
  });

  it('reads feed signals from the catalog record: a variant GTIN, the deepest path and a real zero image count', async () => {
    const shop = await auditTenant(db, fixtures);
    await importCatalog(
      db,
      { workspaceId: shop.workspaceId, projectId: shop.projectId },
      [
        'id,item_group_id,title,brand,description,price,link,image_link,additional_image_link,gtin,product_type',
        'R-9,R,Road Runner,Acme,Light road shoe,120 USD,https://shop.example/products/road,https://cdn.example/r.png,https://cdn.example/r2.png,0012345678905,Footwear > Running > Road',
        'S-1,,Wool Sock,,,12 USD,https://shop.example/products/sock,,,,',
      ].join('\n'),
      'merchant_center',
    );
    await db
      .updateTable('commerce_products')
      .set({ brand: '  ', gtin: ' ' })
      .where('workspace_id', '=', shop.workspaceId)
      .where('name', '=', 'Wool Sock')
      .execute();
    const { body } = await read(shop, 'window=90');
    expect(body.items.map((row) => [row.name, row.feed])).toEqual([
      [
        'Road Runner',
        { gtin: true, brand: true, description_chars: 15, category_depth: 3, image_count: 2 },
      ],
      [
        'Wool Sock',
        { gtin: false, brand: false, description_chars: 0, category_depth: 0, image_count: 0 },
      ],
    ]);
  });

  it('narrows the executions by window, engine and prompt set', async () => {
    const thirty = await read(t, 'window=30');
    expect(thirty.body.executions).toBe(3);
    expect(summary(thirty.body)[0]).toEqual(['Acme Road Runner', 'owned', 2, 2 / 3, 0.5, 1.5]);

    const chatgpt = await read(t, 'window=90&engine=chatgpt');
    expect(chatgpt.body.executions).toBe(3);
    expect(summary(chatgpt.body)[0]).toEqual(['Acme Road Runner', 'owned', 2, 2 / 3, 1, 1]);

    const none = await read(t, `window=90&prompt_set=${randomUUID()}`);
    expect(none.body.executions).toBe(0);
    expect(summary(none.body)).toEqual([
      ['Acme Road Runner', 'owned', 0, null, null, null],
      ['Acme Trail Climber', 'owned', 0, null, null, null],
    ]);
    const own = await read(t, `window=90&prompt_set=${t.setId}`);
    expect(own.body.executions).toBe(4);
  });

  it('filters holders by category and search, and sorts by the chosen metric', async () => {
    const trail = await read(t, `window=90&source=all&category=${trailCategory}`);
    expect(trail.body.items.map((row) => row.name)).toEqual(['Acme Trail Climber']);
    const competitors = await read(t, 'window=90&source=competitors&sort=name');
    expect(competitors.body.items.map((row) => row.name)).toEqual(['Rival Pacer', 'Zoom Glide']);
    const search = await read(t, 'window=90&source=all&q=PACER');
    expect(search.body.items.map((row) => row.name)).toEqual(['Rival Pacer']);
    const position = await read(t, 'window=90&source=all&sort=position');
    expect(position.body.items.map((row) => row.name)).toEqual([
      'Acme Road Runner',
      'Rival Pacer',
      'Acme Trail Climber',
      'Zoom Glide',
    ]);
    const name = await read(t, 'window=90&source=all&sort=name');
    expect(name.body.items.map((row) => row.name)).toEqual([
      'Acme Road Runner',
      'Acme Trail Climber',
      'Rival Pacer',
      'Zoom Glide',
    ]);
  });

  it('pages by keyset cursor and refuses a cursor from other filters', async () => {
    const names: string[] = [];
    const joined: unknown[] = [];
    let cursor: string | null = null;
    do {
      const page: CommerceProductPage = (
        await read(
          t,
          `window=90&source=all&sort=win_rate&limit=1${cursor ? `&cursor=${cursor}` : ''}`,
        )
      ).body;
      expect(page.total).toBe(4);
      names.push(...page.items.map((row) => row.name));
      joined.push(
        ...page.items.map((row) => [
          row.mentioned_price.median,
          row.mentioned_price.quoted,
          row.merchants.map((m) => m.name),
          row.category_ids.length,
        ]),
      );
      cursor = page.next_cursor;
    } while (cursor);
    expect(names).toEqual(['Acme Road Runner', 'Rival Pacer', 'Acme Trail Climber', 'Zoom Glide']);
    expect(joined).toEqual([
      [120, 2, ['Runner Store', 'shoes.example.eu'], 1],
      [95, 1, ['pacer.example'], 0],
      [null, 0, [], 1],
      [null, 0, [], 0],
    ]);

    const first = await read(t, 'window=90&source=all&sort=win_rate&limit=1');
    const replayed = await read(
      t,
      `window=90&source=catalog&sort=win_rate&limit=1&cursor=${first.body.next_cursor}`,
    );
    expect(replayed.status).toBe(422);
    const elsewhere = await read(
      foreign,
      `window=90&source=all&sort=win_rate&limit=1&cursor=${first.body.next_cursor}`,
    );
    expect(elsewhere.status).toBe(422);
    expect((await read(t, 'window=14')).status).toBe(422);
  });

  it('counts each answer through the catalog revision current when its prompt ran', async () => {
    const later = await auditTenant(db, fixtures);
    const scope = { workspaceId: later.workspaceId, projectId: later.projectId };
    const [header, road, trail] = CATALOG.split('\n');
    await importCatalog(db, scope, [header, road].join('\n'));
    await answer(later, '1. Acme Road Runner for daily miles\n2. Acme Trail Climber for trails');
    await importCatalog(db, scope, [header, road, trail].join('\n'));

    const { body } = await read(later, 'window=90');
    expect(body.executions).toBe(1);
    expect(summary(body)).toEqual([
      ['Acme Road Runner', 'owned', 1, 1, 1, 1],
      ['Acme Trail Climber', 'owned', 0, 0, null, null],
    ]);
  });

  it('merges one product’s records across targets into one row and one page', async () => {
    const merged = await auditTenant(db, fixtures);
    const scope = { workspaceId: merged.workspaceId, projectId: merged.projectId };
    await importCatalog(db, scope, CATALOG);
    await addCompetitor(db, merged, 'Rival Pacer');
    const ids = (table: 'commerce_products' | 'commerce_categories', name: string) =>
      db
        .selectFrom(table)
        .select('id')
        .where('workspace_id', '=', merged.workspaceId)
        .where('name', '=', name)
        .executeTakeFirstOrThrow();
    const [road, trail] = [
      (await ids('commerce_products', 'Acme Road Runner')).id,
      (await ids('commerce_categories', 'Trail')).id,
    ];
    const trailRecord = randomUUID();
    await db
      .insertInto('commerce_competitor_candidates')
      .values({
        id: trailRecord,
        workspace_id: merged.workspaceId,
        project_id: merged.projectId,
        target_kind: 'category',
        target_id: trail,
        canonical_url: 'https://rival.example/products/rival-pacer',
        product_name: 'Rival Pacer',
        brand_name: 'Rival',
        evidence: '{}',
        source_kind: 'ai_observed',
        state: 'pending',
        created_at: new Date(),
      })
      .execute();
    const won = await answer(merged, '1. Rival Pacer for tempo days');
    const lost = await answer(merged, '1. Acme Road Runner for daily miles\n2. Rival Pacer');
    const sighting = (task: string, target: { kind: string; id: string }, holder?: string) =>
      asOwner((owner) =>
        owner
          .updateTable('commerce_recommendation_observations')
          .set({
            target_kind: target.kind,
            target_id: target.id,
            ...(holder ? { competitor_candidate_id: holder } : {}),
          })
          .where('task_id', '=', task)
          .where('observed_product', '=', 'Rival Pacer')
          .execute(),
      );
    await sighting(won, { kind: 'product', id: road });
    await sighting(lost, { kind: 'category', id: trail }, trailRecord);

    const { body } = await read(merged, 'window=90&source=all');
    expect(summary(body)).toEqual([
      ['Rival Pacer', 'approved_competitor', 2, 1, 0.5, 1.5],
      ['Acme Road Runner', 'owned', 1, 0.5, 1, 1],
      ['Acme Trail Climber', 'owned', 0, 0, null, null],
    ]);
    const rival = body.items[0]!.holder_id;
    const inTrail = await read(merged, `window=90&source=all&category=${trail}`);
    expect(inTrail.body.items.map((row) => [row.name, row.holder_id])).toEqual([
      ['Rival Pacer', rival],
      ['Acme Trail Climber', expect.any(String)],
    ]);
    const page = await detail(merged, trailRecord);
    expect(page.body.product).toMatchObject({ holder_id: rival, appearances: 2 });
    expect(page.body.answers.map((row) => row.task_id).sort()).toEqual([won, lost].sort());
    expect((await detail(foreign, trailRecord)).status).toBe(404);
  });

  it('reads only the authorized workspace’s answers and holders', async () => {
    const theirs = await read(foreign, 'window=90&source=all');
    expect(theirs.body.executions).toBe(1);
    expect(summary(theirs.body)).toEqual([
      ['Acme Road Runner', 'owned', 1, 1, 1, 1],
      ['Acme Trail Climber', 'owned', 0, 0, null, null],
    ]);
    expect((await read(t, '', foreign.workspaceId)).status).toBe(404);
  });
});

describe('AI referral item revenue', () => {
  const end = '2026-11-30';
  const days = Array.from({ length: 7 }, (_, i) =>
    new Date(Date.parse(end) - i * 86_400_000).toISOString().slice(0, 10),
  );
  const product = (tenant: Tenant, name: string) =>
    db
      .updateTable('commerce_products')
      .where('workspace_id', '=', tenant.workspaceId)
      .where('project_id', '=', tenant.projectId)
      .where('name', '=', name);
  const coverDays = (
    tenant: Tenant,
    {
      complete = () => true,
      currency = 'USD',
      purchases = 4,
    }: { complete?: (day: string) => boolean; currency?: string | null; purchases?: number } = {},
  ) =>
    db
      .insertInto('ga4_item_revenue_days')
      .values(
        days.map((day) => ({
          workspace_id: tenant.workspaceId,
          project_id: tenant.projectId,
          reporting_date: day,
          complete: complete(day),
          currency_code: currency,
          item_rows: day === end ? purchases : 0,
          formula_version: 'test',
        })),
      )
      .execute();
  const sold = (tenant: Tenant, item: string, revenue: number) =>
    db
      .insertInto('ga4_item_revenue_daily')
      .values({
        id: randomUUID(),
        workspace_id: tenant.workspaceId,
        project_id: tenant.projectId,
        reporting_date: end,
        item_id: item,
        ai_item_revenue: revenue,
        ai_items_purchased: 1,
        source_metric_row_ids: '[]',
        formula_version: 'test',
      })
      .execute();
  const clear = () =>
    db
      .deleteFrom('ga4_item_revenue_days')
      .where('workspace_id', 'in', [t.workspaceId, foreign.workspaceId])
      .execute();
  const revenue = async (tenant: Tenant) => {
    const { body } = await read(tenant, 'window=7&source=all');
    return [
      body.revenue_currency,
      body.items
        .map((row) => [row.name, row.ai_revenue])
        .sort(([a], [b]) => String(a).localeCompare(String(b))),
    ];
  };

  it('matches item IDs to one product’s SKU or variant SKU and keeps unavailable apart from zero', async () => {
    await product(t, 'Acme Road Runner')
      .set({
        sku: 'SKU-ROAD',
        variants: JSON.stringify([
          { title: 'Wide', sku: 'SHARED', gtin: '', price: null, url: '' },
        ]),
      })
      .execute();
    await product(t, 'Acme Trail Climber')
      .set({
        sku: 'SHARED',
        variants: JSON.stringify([
          { title: 'Nine', sku: 'SKU-TRAIL-9', gtin: '', price: null, url: '' },
        ]),
      })
      .execute();
    const unavailable = [
      null,
      [
        ['Acme Road Runner', null],
        ['Acme Trail Climber', null],
        ['Rival Pacer', null],
        ['Zoom Glide', null],
      ],
    ];
    expect(await revenue(t)).toEqual(unavailable);

    await coverDays(t);
    await coverDays(foreign);
    await sold(t, 'SKU-ROAD', 40);
    await sold(t, 'SHARED', 99);
    await sold(t, 'NOT-IN-CATALOG', 5);
    await sold(foreign, 'SKU-ROAD', 1000);
    await product(foreign, 'Acme Road Runner').set({ sku: 'SKU-ROAD' }).execute();
    expect(await revenue(t)).toEqual([
      'USD',
      [
        ['Acme Road Runner', 40],
        ['Acme Trail Climber', 0],
        ['Rival Pacer', null],
        ['Zoom Glide', null],
      ],
    ]);
    await sold(t, 'SKU-TRAIL-9', 15);
    const detailed = await detail(t, await holderId(t, 'Acme Trail Climber'), 'window=7');
    expect([detailed.body.revenue_currency, detailed.body.product.ai_revenue]).toEqual(['USD', 15]);
    expect(await revenue(foreign)).toEqual([
      'USD',
      [
        ['Acme Road Runner', 1000],
        ['Acme Trail Climber', null],
      ],
    ]);

    await clear();
    for (const gap of [
      { complete: (day: string) => day !== days[3] },
      { currency: null },
      { purchases: 0 },
    ]) {
      await clear();
      await coverDays(t, gap);
      expect(await revenue(t)).toEqual(unavailable);
    }
    await clear();
  });
});

async function detail(t: Tenant, holder: string, query = 'window=90') {
  const token = await sessionToken({ sub: t.userId, ver: 0 });
  const response = await app.request(
    `/api/v1/projects/${t.projectId}/commerce/products/${holder}?${query}`,
    {
      headers: {
        'x-workspace-id': t.workspaceId,
        cookie: `${TEST_SESSION_COOKIE}=${token}`,
      },
    },
  );
  return { status: response.status, body: (await response.json()) as CommerceProductDetail };
}

async function holderId(t: Tenant, name: string) {
  const all = await read(t, 'window=90&source=all');
  return all.body.items.find((row) => row.name === name)!.holder_id;
}

describe('Product detail read', () => {
  it('reads one product’s metrics and the answers behind them', async () => {
    const { status, body } = await detail(t, await holderId(t, 'Acme Road Runner'));
    expect(status).toBe(200);
    expect(body.executions).toBe(4);
    expect(body.product).toMatchObject({
      name: 'Acme Road Runner',
      kind: 'owned',
      appearances: 3,
      visibility: 0.75,
      win_rate: 2 / 3,
      position: 4 / 3,
      catalog_price: { min: 120, max: 120, list: null, currency: 'USD' },
      description: '',
      image_url: null,
    });
    expect(
      body.competing.map((row) => [row.name, row.kind, row.shared, row.ahead, row.position]),
    ).toEqual([['Rival Pacer', 'approved_competitor', 2, 1, 1.5]]);
    expect(body.product.rating).toEqual({ median: 4.8, reviews: 537 });
    expect(body.competing.map((row) => row.rating)).toEqual([{ median: 4.5, reviews: 20 }]);
    expect(body.merchants).toEqual([
      { name: 'Runner Store', count: 2 },
      { name: 'shoes.example.eu', count: 1 },
    ]);
    expect(body.sources).toEqual([
      {
        url: 'https://reviews.example/best-road',
        title: 'Best road shoes',
        domain: 'reviews.example',
        count: 1,
      },
    ]);
    expect(body.fan_out_queries).toEqual([{ query: 'best road running shoes', count: 1 }]);
    expect(body.prompts).toEqual([
      expect.objectContaining({
        prompt_id: t.promptId,
        executions: 4,
        appearances: 3,
        visibility: 0.75,
        win_rate: 2 / 3,
        position: 4 / 3,
      }),
    ]);
    expect(
      body.answers.map((row) => [row.task_id, row.prompt_id, row.engine, row.rank, row.outcome]),
    ).toEqual([
      [second, t.promptId, 'gemini', 2, 'lost'],
      [first, t.promptId, 'chatgpt', 1, 'won'],
      [third, t.promptId, 'chatgpt', 1, 'won'],
    ]);
    expect(body.answer_total).toBe(3);
    expect(body.rank_split).toEqual({ first: 2, second: 1, third: 0, lower: 0 });
    expect(body.trend.map((day) => day.date)).toEqual(
      [...new Set(body.trend.map((day) => day.date))].sort(),
    );
    expect(
      body.trend.reduce(
        (sum, day) => [sum[0]! + day.executions, sum[1]! + day.appearances],
        [0, 0],
      ),
    ).toEqual([4, 3]);
    expect(body.trend.every((day) => day.visibility === day.appearances / day.executions)).toBe(
      true,
    );
    expect(body.actions).toEqual([]);
  });

  it('reads a competitor’s page and narrows every section to the chosen executions', async () => {
    const rival = await detail(t, await holderId(t, 'Rival Pacer'));
    expect(rival.body.product).toMatchObject({ kind: 'approved_competitor', appearances: 2 });
    expect(rival.body.competing.map((row) => [row.name, row.shared, row.ahead])).toEqual([
      ['Acme Road Runner', 2, 1],
      ['Acme Trail Climber', 1, 0],
    ]);

    const chatgpt = await detail(
      t,
      await holderId(t, 'Acme Road Runner'),
      'window=30&engine=chatgpt',
    );
    expect(chatgpt.body.executions).toBe(2);
    expect(chatgpt.body.answers.map((row) => row.task_id)).toEqual([first]);
    expect(chatgpt.body.competing.map((row) => [row.name, row.shared, row.ahead])).toEqual([
      ['Rival Pacer', 1, 0],
    ]);
  });

  it('finds no page for a holder outside the authorized project or the listed holders', async () => {
    const road = await holderId(t, 'Acme Road Runner');
    expect((await detail(foreign, road)).status).toBe(404);
    const rejected = await db
      .selectFrom('commerce_competitor_candidates')
      .select('id')
      .where('workspace_id', '=', t.workspaceId)
      .where('product_name', '=', 'Dropped Dash')
      .executeTakeFirstOrThrow();
    expect((await detail(t, rejected.id)).status).toBe(404);
    const theirs = await detail(foreign, await holderId(foreign, 'Acme Road Runner'));
    expect(theirs.body.answer_total).toBe(1);
    expect(theirs.body.sources).toEqual([]);
  });

  it('lists a prompt that targets the product’s category even where no answer named it', async () => {
    const trail = await holderId(t, 'Acme Trail Climber');
    const prompts = async () =>
      (await detail(t, trail, 'window=30&engine=gemini')).body.prompts.map((row) => [
        row.prompt_id,
        row.appearances,
      ]);
    expect(await prompts()).toEqual([]);
    const targetId = randomUUID();
    await db
      .insertInto('commerce_prompt_targets')
      .values({
        id: targetId,
        workspace_id: t.workspaceId,
        project_id: t.projectId,
        prompt_id: t.promptId,
        target_kind: 'category',
        target_id: trailCategory,
        template_version: 'test',
        created_at: new Date(),
      })
      .execute();
    try {
      expect(await prompts()).toEqual([[t.promptId, 0]]);
    } finally {
      await db
        .deleteFrom('commerce_prompt_targets')
        .where('workspace_id', '=', t.workspaceId)
        .where('id', '=', targetId)
        .execute();
    }
  });

  it('drops a competitor rejected after its answers from the competing products', async () => {
    const road = await holderId(t, 'Acme Road Runner');
    const rival = await holderId(t, 'Rival Pacer');
    await db
      .updateTable('commerce_competitor_candidates')
      .set({ state: 'rejected' })
      .where('id', '=', rival)
      .execute();
    const { body } = await detail(t, road);
    expect(body.competing).toEqual([]);
    expect((await detail(t, rival)).status).toBe(404);
  });
});
