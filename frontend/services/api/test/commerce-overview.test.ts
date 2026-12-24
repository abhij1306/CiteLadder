import { randomUUID } from 'node:crypto';
import type {
  CommerceMarketplaces,
  CommerceShoppingOverview,
} from '@citeladder/contracts/commerce-suite';
import { CompiledQuery, sql } from 'kysely';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.ts';
import { auditRuntime } from '../src/audits/config.ts';
import { marketplacesSql } from '../src/commerce/marketplaces.ts';
import { shoppingOverview } from '../src/commerce/overview.ts';
import { productList } from '../src/commerce/product-context.ts';
import { shelfPolicy } from '../src/commerce/shelf-parsing.ts';
import { dispatchTool } from '../src/mcp/tools.ts';
import { importCatalog } from './commerce-support.ts';
import { auditTenant } from './audit-fixtures.ts';
import { addCompetitor, recordAnswer } from './commerce-answer-fixtures.ts';
import { recordStatements } from './statement-log.ts';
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
  'https://shop.example/products/sock,Acme Merino Sock,Acme,15,USD,Road',
].join('\n');

async function answer(t: Tenant, text: string): Promise<string> {
  const { taskId } = await recordAnswer(db, t, text, { runtime, worker: 'overview-worker' });
  tasks.push(taskId);
  return taskId;
}

const merchant = (task: string, product: string, host: string) =>
  asOwner((owner) =>
    owner
      .updateTable('commerce_recommendation_observations')
      .set({ merchant_domain: host })
      .where('task_id', '=', task)
      .where('observed_product', '=', product)
      .execute(),
  );

const fanout = (task: string, queries: string[]) =>
  db
    .updateTable('response_analyses')
    .set({
      fanout_queries: queries,
      fanout_state: queries.length ? 'queries_available' : 'count_only',
    })
    .where('task_id', '=', task)
    .execute();

async function read(t: Tenant, query = '', workspace = t.workspaceId) {
  const token = await sessionToken({ sub: t.userId, ver: 0 });
  const response = await app.request(
    `/api/v1/projects/${t.projectId}/commerce/overview${query ? `?${query}` : ''}`,
    { headers: { 'x-workspace-id': workspace, cookie: `${TEST_SESSION_COOKIE}=${token}` } },
  );
  return { status: response.status, body: (await response.json()) as CommerceShoppingOverview };
}

async function marketplaces(t: Tenant, workspace = t.workspaceId) {
  const token = await sessionToken({ sub: t.userId, ver: 0 });
  const response = await app.request(`/api/v1/projects/${t.projectId}/commerce/marketplaces`, {
    headers: { 'x-workspace-id': workspace, cookie: `${TEST_SESSION_COOKIE}=${token}` },
  });
  return { status: response.status, body: (await response.json()) as CommerceMarketplaces };
}

const names = (rows: { name: string }[]) => rows.map((row) => row.name);

let t: Tenant;
let foreign: Tenant;
let roadCategory: string;
let answered: string[];

async function categoryId(tenant: Tenant, name: string) {
  return (
    await db
      .selectFrom('commerce_categories')
      .select('id')
      .where('workspace_id', '=', tenant.workspaceId)
      .where('name', '=', name)
      .executeTakeFirstOrThrow()
  ).id;
}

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

  const first = await answer(
    t,
    '1. Acme Road Runner for daily miles\n2. Rival Pacer for tempo days\n3. Acme Trail Climber for rocky trails',
  );
  const second = await answer(
    t,
    '1. Rival Pacer is the best value\n2. Acme Road Runner close behind',
  );
  const third = await answer(t, 'Most runners should get a gait analysis first.');
  await answer(foreign, '1. Acme Road Runner for daily miles');
  await merchant(first, 'Acme Road Runner', 'www.amazon.com');
  await merchant(second, 'Acme Road Runner', 'www.amazon.com');
  await merchant(second, 'Rival Pacer', 'rival.example');
  await fanout(first, ['best road running shoes', 'best road running shoes', 'acme reviews']);
  await fanout(second, []);
  await fanout(third, ['gait analysis near me']);
  answered = [first, second, third];
  roadCategory = await categoryId(t, 'Road');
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

describe('Shopping overview read', () => {
  it('ranks brands with Share of Shelf, and every product holder', async () => {
    const { status, body } = await read(t);
    expect(status).toBe(200);
    expect(body).toMatchObject({
      window_days: 30,
      category: null,
      executions: 3,
      comparison: { status: 'no_baseline', previous_executions: 0 },
      slots: 5,
    });
    expect(body.brands).toEqual([
      {
        brand: 'Acme Corp',
        owned: true,
        visibility: 2 / 3,
        visibility_change: null,
        appearances: 2,
        ordered_appearances: 2,
        win_rate: 0.5,
        position: 1.5,
        slots: 3,
        share_of_shelf: 3 / 5,
      },
      {
        brand: 'Rival',
        owned: false,
        visibility: 2 / 3,
        visibility_change: null,
        appearances: 2,
        ordered_appearances: 2,
        win_rate: 0.5,
        position: 1.5,
        slots: 2,
        share_of_shelf: 2 / 5,
      },
    ]);
    expect(
      body.products.map((row) => [row.name, row.kind, row.appearances, row.win_rate, row.position]),
    ).toEqual([
      ['Acme Road Runner', 'owned', 2, 0.5, 1.5],
      ['Rival Pacer', 'approved_competitor', 2, 0.5, 1.5],
      ['Acme Trail Climber', 'owned', 1, 0, 3],
      ['Acme Merino Sock', 'owned', 0, null, null],
    ]);
    const { days, brands } = body.trend;
    expect(days.reduce((sum, day) => sum + day.executions, 0)).toBe(3);
    expect(brands.map((brand) => [brand.brand, brand.owned])).toEqual([
      ['Acme Corp', true],
      ['Rival', false],
    ]);
    for (const brand of brands) {
      expect(brand.visibility).toHaveLength(days.length);
      expect(
        brand.visibility.reduce((sum, share, index) => sum + share * days[index]!.executions, 0),
      ).toBeCloseTo(2);
    }
  });

  it('counts gendered twins named as one model as one slot of the shelf', async () => {
    const tenant = await auditTenant(db, fixtures);
    await importCatalog(
      db,
      { workspaceId: tenant.workspaceId, projectId: tenant.projectId },
      [
        'link,title,brand',
        'https://shop.example/products/road,Acme Road Runner,Acme',
        "https://shop.example/products/ride-m,Acme Ride 17 Men's,Acme",
        "https://shop.example/products/ride-w,Acme Ride 17 Women's,Acme",
      ].join('\n'),
    );
    await addCompetitor(db, tenant, 'Rival Pacer');
    await answer(tenant, '1. Acme Ride 17 for daily miles\n2. Rival Pacer for tempo days');
    const { body } = await read(tenant);
    expect(body.slots).toBe(2);
    expect(
      body.brands.map((row) => [row.brand, row.appearances, row.slots, row.share_of_shelf]),
    ).toEqual([
      ['Acme Corp', 1, 1, 0.5],
      ['Rival', 1, 1, 0.5],
    ]);
  });

  it('keeps your brand on the trend at zero when no answer names it', async () => {
    const unnamed = await auditTenant(db, fixtures);
    await importCatalog(
      db,
      { workspaceId: unnamed.workspaceId, projectId: unnamed.projectId },
      CATALOG,
    );
    await addCompetitor(db, unnamed, 'Rival Pacer');
    await answer(unnamed, '1. Rival Pacer is the best value');
    const { trend } = (await read(unnamed)).body;
    expect(trend.days.map((day) => day.executions)).toEqual([1]);
    expect(trend.brands.map((brand) => [brand.brand, brand.owned, brand.visibility])).toEqual([
      ['Rival', false, [1]],
      ['Acme Corp', true, [0]],
    ]);
  });

  it('leaves answers read before brand names were recorded out of brand visibility', async () => {
    const mixed = await auditTenant(db, fixtures);
    await importCatalog(
      db,
      { workspaceId: mixed.workspaceId, projectId: mixed.projectId },
      CATALOG,
    );
    await addCompetitor(db, mixed, 'Rival Pacer');
    const older = await answer(mixed, 'Most runners should get a gait analysis first.');
    await answer(mixed, '1. Acme Road Runner for daily miles');
    const readBy = (parser: string) =>
      asOwner((owner) =>
        owner
          .updateTable('commerce_match_passes')
          .set({ parser_version: parser })
          .where('task_id', '=', older)
          .execute(),
      );
    const seen = async (query = '') => {
      const { body } = await read(mixed, query);
      return [
        body.executions,
        body.brand_executions,
        body.brands.find((row) => row.owned)?.visibility,
        body.trend.days.reduce((sum, day) => sum + day.executions, 0),
        body.products.find((row) => row.name === 'Acme Road Runner')?.visibility,
      ];
    };
    expect(await seen()).toEqual([2, 2, 0.5, 2, 0.5]);
    await readBy('commerce-recommendation-parser-4');
    expect(await seen()).toEqual([2, 1, 1, 1, 0.5]);
    expect(await seen(`category=${await categoryId(mixed, 'Road')}`)).toEqual([2, 2, 0.5, 2, 0.5]);
    await asOwner((owner) =>
      owner
        .updateTable('commerce_match_passes')
        .set({ parser_version: 'commerce-recommendation-parser-4' })
        .where('workspace_id', '=', mixed.workspaceId)
        .execute(),
    );
    expect(await seen()).toEqual([2, 0, null, 0, 0.5]);
  });

  it('orders brands named equally often by their shelf slots, before cutting the list', async () => {
    const tenant = await auditTenant(db, fixtures);
    const { workspaceId, projectId } = tenant;
    await importCatalog(db, { workspaceId, projectId }, CATALOG);
    const mentioned = [...'ABCDEFGHIJ'].map((letter) => `${letter}brand`);
    const resolver = {
      model: 'fixture',
      resolve: async () => ({
        recommendations: [
          ...mentioned.map((brand, span) => ({
            span,
            kind: 'brand' as const,
            title: brand,
            brand,
          })),
          { span: mentioned.length, title: 'Clifton', brand: 'Zbrand' },
        ],
      }),
    };
    const lines = [
      ...mentioned.map((brand) => `${brand} is worth a look`),
      'Zbrand Clifton for runs',
    ];
    const { taskId } = await recordAnswer(
      db,
      tenant,
      lines.map((line, index) => `${index + 1}. ${line}`).join('\n'),
      { runtime, worker: 'overview-worker', resolver },
    );
    tasks.push(taskId);
    const { body } = await read(tenant);
    const rivals = ['Zbrand', ...mentioned.slice(0, 9)];
    expect(body.brands.filter((row) => !row.owned).map((row) => row.brand)).toEqual(rivals);
    const trend = body.trend.brands.filter((row) => !row.owned).map((row) => row.brand);
    expect(trend).toContain('Zbrand');
  });

  it('ranks every brand and competitor product an answer names, with your products under your brand', async () => {
    const named = await auditTenant(db, fixtures);
    await importCatalog(
      db,
      { workspaceId: named.workspaceId, projectId: named.projectId },
      CATALOG,
    );
    const resolver = {
      model: 'fixture',
      resolve: async () => ({
        recommendations: [
          { span: 0, title: 'Clifton', brand: 'Hoka' },
          { span: 1, title: 'Road Runner', brand: 'Acme' },
          { span: 2, kind: 'brand', title: 'Brooks', brand: 'Brooks' },
        ],
      }),
    };
    const { taskId } = await recordAnswer(
      db,
      named,
      '1. Hoka Clifton for long runs\n2. Acme Road Runner for daily miles\n3. Brooks is worth a look',
      { runtime, worker: 'overview-worker', resolver },
    );
    tasks.push(taskId);
    const { body } = await read(named);
    expect(
      body.brands.map((row) => [row.brand, row.owned, row.appearances, row.position, row.slots]),
    ).toEqual([
      ['Acme Corp', true, 1, 2, 1],
      ['Hoka', false, 1, 1, 1],
      ['Brooks', false, 1, 3, 0],
    ]);
    expect(body.products.map((row) => [row.name, row.kind, row.appearances])).toContainEqual([
      'Clifton',
      'ai_observed_competitor',
      1,
    ]);
    const candidates = await db
      .selectFrom('commerce_competitor_candidates')
      .select(['product_name', 'brand_name', 'canonical_url', 'target_kind', 'state'])
      .where('workspace_id', '=', named.workspaceId)
      .execute();
    expect(candidates).toEqual([
      {
        product_name: 'Clifton',
        brand_name: 'Hoka',
        canonical_url: '',
        target_kind: null,
        state: 'pending',
      },
    ]);
    const extraction = await db
      .selectFrom('commerce_answer_extractions')
      .select(['model_version', 'spans'])
      .where('workspace_id', '=', named.workspaceId)
      .execute();
    expect(extraction).toEqual([
      {
        model_version: 'fixture',
        spans: [
          'Hoka Clifton for long runs',
          'Acme Road Runner for daily miles',
          'Brooks is worth a look',
        ],
      },
    ]);
  });

  it('lists the catalog’s most and least visible products without overlap', async () => {
    const { body } = await read(t);
    expect(names(body.most_visible)).toEqual(['Acme Road Runner', 'Acme Trail Climber']);
    expect(names(body.least_visible)).toEqual(['Acme Merino Sock']);
  });

  it('reads merchants and the fan-out of answers that held a product', async () => {
    const { body } = await read(t);
    expect(body.merchants).toEqual([
      { name: 'www.amazon.com', answers: 2, products: 1 },
      { name: 'rival.example', answers: 1, products: 1 },
    ]);
    expect(body.fanout).toEqual({
      answers: 2,
      answers_with_queries: 1,
      answers_without_search: 0,
      queries: [
        { query: 'acme reviews', answers: 1 },
        { query: 'best road running shoes', answers: 1 },
      ],
    });
  });

  it('reads the Shopping rate over ChatGPT answers whose formats were read, unknown before any', async () => {
    const formats = (task: string, state: string, shown: string[] | null) =>
      db
        .updateTable('response_analyses')
        .set({
          answer_format_state: state,
          answer_formats: shown,
          in_text_link_count: shown ? 0 : null,
        })
        .where('workspace_id', '=', t.workspaceId)
        .where('task_id', '=', task)
        .execute();
    const [first, second, third] = answered as [string, string, string];
    for (const task of answered) await formats(task, 'not_applicable', null);
    expect((await read(t)).body.shopping).toEqual({ carousel: 0, observed: 0, share: null });
    await formats(first, 'observed', ['shopping', 'image']);
    await formats(second, 'observed', []);
    await formats(third, 'unavailable', null);
    const { body } = await read(t);
    expect([body.shopping, body.engines]).toEqual([
      { carousel: 1, observed: 2, share: 0.5 },
      ['chatgpt'],
    ]);
  });

  it('narrows to a category and reads its latest shelf snapshot', async () => {
    const before = await read(t, `category=${roadCategory}`);
    expect(names(before.body.products)).toEqual([
      'Acme Road Runner',
      'Rival Pacer',
      'Acme Merino Sock',
    ]);
    expect(before.body.category_shelf).toBeNull();
    expect(before.body.slots).toBe(4);
    expect(before.body.brands.map((row) => [row.brand, row.appearances, row.slots])).toEqual([
      ['Acme Corp', 2, 2],
      ['Rival', 2, 2],
    ]);

    const [audit] = await db
      .selectFrom('audits')
      .select('id')
      .where('workspace_id', '=', t.workspaceId)
      .limit(1)
      .execute();
    const measured = new Date('2026-11-01T00:00:00.000Z');
    await db
      .insertInto('commerce_shelf_snapshots')
      .values({
        id: randomUUID(),
        workspace_id: t.workspaceId,
        project_id: t.projectId,
        audit_id: audit!.id,
        target_kind: 'category',
        target_id: roadCategory,
        formula_version: 'test',
        product_visibility: 0,
        share_of_shelf: null,
        average_shelf_position: null,
        first_position_win_rate: null,
        successful_execution_count: 0,
        recognized_slot_count: 0,
        ranked_execution_count: 0,
        source_observation_ids: '[]',
        context_snapshot: '{}',
        created_at: measured,
      })
      .execute();
    const after = await read(t, `category=${roadCategory}`);
    expect(after.body.category_shelf).toEqual({
      product_visibility: null,
      share_of_shelf: null,
      average_shelf_position: null,
      first_position_win_rate: null,
      successful_execution_count: 0,
      recognized_slot_count: 0,
      ranked_execution_count: 0,
      measured_at: measured.toISOString(),
    });
  });

  it('keeps visibility unavailable when no answer is in the window', async () => {
    const empty = await auditTenant(db, fixtures);
    await importCatalog(
      db,
      { workspaceId: empty.workspaceId, projectId: empty.projectId },
      CATALOG,
    );
    const { body } = await read(empty, 'window=7');
    expect(body).toMatchObject({
      window_days: 7,
      executions: 0,
      comparison: { status: 'no_observations' },
      slots: 0,
    });
    expect(body.brands).toEqual([
      {
        brand: 'Acme Corp',
        owned: true,
        visibility: null,
        visibility_change: null,
        appearances: 0,
        ordered_appearances: 0,
        win_rate: null,
        position: null,
        slots: 0,
        share_of_shelf: null,
      },
    ]);
    expect((await read(empty, 'window=14')).status).toBe(422);
  });

  it('says that the latest run went without the catalog, until a run has it again', async () => {
    const tenant = await auditTenant(db, fixtures);
    const reason = async () => (await read(tenant)).body.catalog_left_out;
    const run = (configuration: Record<string, string>, minutes: number) =>
      fixtures.audit(tenant, {
        configuration,
        completedAt: new Date(Date.now() - minutes * 60_000),
      });
    await run({}, 30);
    expect(await reason()).toBeUndefined();
    await run({ catalog_left_out: 'too_large' }, 20);
    expect(await reason()).toBe('too_large');
    await run({}, 10);
    expect(await reason()).toBeUndefined();
  });

  it('compares visibility with the previous comparable window, never inventing a zero', async () => {
    const d = await auditTenant(db, fixtures);
    await importCatalog(db, { workspaceId: d.workspaceId, projectId: d.projectId }, CATALOG);
    await answer(d, '1. Acme Road Runner for daily miles');
    const earlier = [
      await recordAnswer(db, d, '1. Acme Road Runner for daily miles', {
        runtime,
        worker: 'overview-worker',
      }),
      await recordAnswer(db, d, 'Most runners should get a gait analysis first.', {
        runtime,
        worker: 'overview-worker',
      }),
    ];
    tasks.push(...earlier.map((row) => row.taskId));
    const thirtyFiveDaysAgo = new Date(Date.now() - 35 * 24 * 60 * 60 * 1000);
    await asOwner((owner) =>
      owner
        .updateTable('audit_tasks')
        .set({ completed_at: thirtyFiveDaysAgo })
        .where(
          'id',
          'in',
          earlier.map((row) => row.taskId),
        )
        .execute(),
    );
    const changes = (body: CommerceShoppingOverview) => ({
      comparison: body.comparison,
      brands: body.brands.map((row) => [row.brand, row.visibility_change]),
      products: body.products.map((row) => [row.name, row.visibility_change]),
    });
    expect(changes((await read(d)).body)).toEqual({
      comparison: { status: 'comparable', previous_executions: 2 },
      brands: [['Acme Corp', 0.5]],
      products: [
        ['Acme Road Runner', 0.5],
        ['Acme Merino Sock', 0],
        ['Acme Trail Climber', 0],
      ],
    });
    const matchedBy = (version: string) =>
      asOwner((owner) =>
        owner
          .updateTable('commerce_match_passes')
          .set({ matcher_version: `commerce-recommendation-matcher-${version}` })
          .where(
            'task_id',
            'in',
            earlier.map((row) => row.taskId),
          )
          .execute(),
      );
    const status = async () => (await read(d)).body.comparison.status;
    const most = shelfPolicy.credited_products_max;
    try {
      await matchedBy('3');
      expect(await status()).toBe('comparable');
      shelfPolicy.credited_products_max = 1;
      expect(await status()).toBe('changed_context');
      await matchedBy('4');
      expect(await status()).toBe('comparable');
      await matchedBy('2');
      shelfPolicy.credited_products_max = most;
      expect(await status()).toBe('changed_context');
    } finally {
      shelfPolicy.credited_products_max = most;
      await matchedBy('4');
    }
    expect(changes((await read(d, 'window=7')).body)).toEqual({
      comparison: { status: 'no_baseline', previous_executions: 0 },
      brands: [['Acme Corp', null]],
      products: [
        ['Acme Road Runner', null],
        ['Acme Merino Sock', null],
        ['Acme Trail Climber', null],
      ],
    });
    await asOwner((owner) =>
      owner
        .updateTable('audits')
        .set({
          configuration: sql`jsonb_set(configuration, '{repetitions}', '2'::jsonb)`,
        })
        .where('id', '=', earlier[0]!.auditId)
        .execute(),
    );
    expect(changes((await read(d)).body)).toMatchObject({
      comparison: { status: 'changed_context', previous_executions: 2 },
      brands: [['Acme Corp', null]],
    });
  });

  it('reads only the authorized workspace’s answers, holders and categories', async () => {
    const theirs = await read(foreign);
    expect(theirs.body.executions).toBe(1);
    expect(theirs.body.products.map((row) => [row.name, row.appearances])).toEqual([
      ['Acme Road Runner', 1],
      ['Acme Merino Sock', 0],
      ['Acme Trail Climber', 0],
    ]);
    expect(theirs.body.merchants).toEqual([]);
    expect(theirs.body.fanout).toEqual({
      answers: 1,
      answers_with_queries: 0,
      answers_without_search: 1,
      queries: [],
    });
    expect((await read(foreign, `category=${roadCategory}`)).status).toBe(404);
    expect((await read(t, '', foreign.workspaceId)).status).toBe(404);
  });

  it('gives MCP the same totals, refusing another project and telling no catalog apart from no answers', async () => {
    const shelf = (tenant: Tenant, args: Record<string, unknown> = {}) =>
      dispatchTool(
        db,
        { kind: 'member', ...tenant },
        'read_ai_shelf',
        { project_id: tenant.projectId, view: 'overview', ...args },
        '',
      );
    expect(await shelf(t)).toMatchObject({
      state: 'available',
      view: 'overview',
      executions: 3,
      slots: 5,
      brands: [{ brand: 'Acme Corp', slots: 3, share_of_shelf: 3 / 5 }, { brand: 'Rival' }],
    });
    await expect(shelf(foreign, { category_id: roadCategory })).rejects.toThrow(
      'category_id is not a category of this project',
    );
    await expect(shelf(foreign, { project_id: t.projectId })).rejects.toThrow();
    const bare = await auditTenant(db, fixtures);
    expect(await shelf(bare)).toEqual({
      state: 'unavailable',
      reason: 'no_product_catalog',
      meaning:
        'The project has no product catalog; for a brand that sells no products, use read_visibility_overview for brand mentions instead.',
      business_applicability: 'unknown',
      artifact_refs: [],
    });
    await importCatalog(db, { workspaceId: bare.workspaceId, projectId: bare.projectId }, CATALOG);
    expect(await shelf(bare, { window_days: 7 })).toMatchObject({
      state: 'available',
      executions: 0,
      slots: 0,
      brands: [{ brand: 'Acme Corp', visibility: null, share_of_shelf: null }],
    });
  });
});

describe('Marketplaces read', () => {
  it('ranks the brand per prompt and merchant over the same answers, per workspace', async () => {
    const ours = await marketplaces(t);
    expect(ours.status).toBe(200);
    expect(ours.body).toEqual({
      window_days: 30,
      executions: 3,
      top_rank: 10,
      prompt_total: 1,
      prompts_in_top: 1,
      merchants: [{ domain: 'www.amazon.com', answers: 2, named: true }],
      prompts: [
        expect.objectContaining({
          prompt_id: t.promptId,
          answers: 3,
          ranks: [{ domain: 'www.amazon.com', rank: 1 }],
          leader: { brand: 'Acme', owned: true },
        }),
      ],
    });
    const theirs = await marketplaces(foreign);
    expect(theirs.body).toMatchObject({ executions: 1, prompts_in_top: 0, merchants: [] });
    expect(theirs.body.prompts[0]).toMatchObject({ ranks: [], leader: { brand: 'Acme' } });
    expect((await marketplaces(t, foreign.workspaceId)).status).toBe(404);
  });

  it('reads each answer of the window once even when the planner has only nested loops to offer', async () => {
    const old = await answer(t, '1. Acme Road Runner for daily miles');
    const longAgo = new Date(Date.now() - 90 * 86_400_000);
    await db
      .updateTable('audit_tasks')
      .set({ completed_at: longAgo })
      .where('id', '=', old)
      .execute();
    await asOwner((owner) =>
      owner
        .updateTable('commerce_match_passes')
        .set({ created_at: longAgo })
        .where('task_id', '=', old)
        .execute(),
    );
    const { recording, statements } = recordStatements(db);
    const loopsOf = async <T>(read: () => Promise<T>) => {
      statements.length = 0;
      const result = await read();
      const plans = await db.transaction().execute(async (trx) => {
        await sql`set local enable_hashjoin = off`.execute(trx);
        await sql`set local enable_mergejoin = off`.execute(trx);
        await sql`set local jit = off`.execute(trx);
        const explained: unknown[] = [];
        for (const { sql: text, parameters } of statements) {
          const explain = CompiledQuery.raw(`explain (analyze, format json) ${text}`, [
            ...parameters,
          ]);
          explained.push((await trx.executeQuery(explain)).rows); // NOSONAR
        }
        return explained;
      });
      const scans = [
        ...JSON.stringify(plans).matchAll(
          /"(?:CTE|Relation) Name":"(passes|scoped_passes|competitor_holders|observed|slots|holders|rivals|asked|audit_tasks)".*?"Actual Rows":(\d+),"Actual Loops":(\d+)/gu,
        ),
      ].map(([, name, rows, loops]) => ({ name, rows: Number(rows), loops: Number(loops) }));
      return {
        result,
        names: scans.map(({ name }) => name),
        mostPasses: Math.max(
          ...scans.filter(({ name }) => name === 'passes').map(({ rows }) => rows),
        ),
        repeated: scans.filter(({ loops }) => loops > 1),
      };
    };

    const placed = await loopsOf(() => marketplacesSql(t, { windowDays: 30 }).execute(recording));
    expect(placed.names).toContain('observed');
    expect(placed.repeated).toEqual([]);
    const overview = await loopsOf(() =>
      shoppingOverview(recording, t, { windowDays: 30, category: null }),
    );
    expect(overview.names).toContain('holders');
    expect(overview.mostPasses).toBe(3);
    expect(overview.repeated).toEqual([]);
    const products = await loopsOf(() =>
      productList(recording, t, {
        source: 'all',
        category: null,
        windowDays: 30,
        engine: null,
        promptSet: null,
        q: null,
        sort: 'visibility',
        cursor: null,
        limit: 25,
      }),
    );
    expect(products.names).toContain('rivals');
    expect(products.mostPasses).toBe(3);
    const shown = products.result.items.length;
    const beyondOncePerShownProduct = products.repeated.filter(
      ({ name, loops }) => loops > shown || !['observed', 'slots'].includes(name!),
    );
    expect(beyondOncePerShownProduct).toEqual([]);
  });
});
