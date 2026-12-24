import { randomUUID } from 'node:crypto';
import { type KyselyPlugin, sql } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { lockAuditEnqueue } from '../src/audits/admission.ts';
import { freezeCommerce } from '../src/commerce/audit-context.ts';
import { addMembership, categoryByName, newProduct } from '../src/commerce/catalog-store.ts';
import { frozenTarget, matchingCatalog } from '../src/commerce/catalog-revisions.ts';
import { pageUrls } from '../src/commerce/projection-facts.ts';
import { policy } from '../src/config.ts';
import { freezeCommerceContext, freezeRevision, wholeMeasurement } from './commerce-support.ts';
import { testDatabase } from './support.ts';
import { VisibilityFixtures } from './visibility-fixtures.ts';
import { prompt, promptSet } from './prompt-fixtures.ts';

const db = testDatabase();
const fixtures = new VisibilityFixtures(db);
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});
async function seed() {
  const t = await fixtures.tenant();
  const scope = { workspaceId: t.workspaceId, projectId: t.projectId };
  const promptId = await prompt(
    db,
    await promptSet(db, t.projectId),
    'Which tools suit beginners?',
  );
  const category = await categoryByName(db, scope, 'Tools');
  const product = await newProduct(db, scope, 'https://shop.example/products/tool');
  await db
    .updateTable('commerce_products')
    .set({ name: 'Small drill', price: '12.50' })
    .where('id', '=', product.id)
    .execute();
  await addMembership(db, scope, product.id, category.id, null);
  const targetId = randomUUID();
  await db
    .insertInto('commerce_prompt_targets')
    .values({
      id: targetId,
      workspace_id: t.workspaceId,
      project_id: t.projectId,
      prompt_id: promptId,
      target_kind: 'category',
      target_id: category.id,
      template_version: 'test',
      approved_at: new Date(),
      created_at: new Date(),
    })
    .execute();
  return { ...t, scope, promptId, productId: product.id, categoryId: category.id, targetId };
}
const storedChunks = ({ projectId }: { projectId: string }) =>
  db
    .selectFrom('commerce_frozen_products')
    .select('id')
    .where('project_id', '=', projectId)
    .orderBy('id')
    .execute();

describe('frozen Commerce audit evidence', () => {
  it('freezes active shelf evidence and only reviewed competitors before later catalog edits', async () => {
    const t = await seed();
    for (const state of ['approved', 'proposed'])
      await db
        .insertInto('commerce_competitor_candidates')
        .values({
          id: randomUUID(),
          workspace_id: t.workspaceId,
          project_id: t.projectId,
          target_kind: 'category',
          target_id: t.categoryId,
          canonical_url: `https://other.example/${state}`,
          product_name: `${state} drill`,
          brand_name: 'Other',
          state,
          source_kind: 'manual',
          evidence: '{}',
          attempt_id: null,
          decision_at: null,
          created_at: new Date(),
        })
        .execute();
    const frozen = await freezeCommerceContext(db, t.scope, [t.promptId]);
    expect(frozen.targets[0]).toMatchObject({
      products: [{ name: 'Small drill', price: 12.5 }],
      approved_competitors: [{ product_name: 'approved drill' }],
    });
    expect(frozen.targets[0]?.approved_competitors).toHaveLength(1);
    await db
      .updateTable('commerce_products')
      .set({ name: 'Edited', lifecycle_state: 'archived' })
      .where('id', '=', t.productId)
      .execute();
    expect(frozen.targets[0]?.products[0]?.name).toBe('Small drill');
    await expect(freezeCommerceContext(db, t.scope, [t.promptId])).rejects.toMatchObject({
      status: 400,
    });
  });
  it('rejects an empty shelf and excludes foreign membership and unapproved prompt targets', async () => {
    const t = await seed(),
      foreign = await seed();
    await db
      .deleteFrom('commerce_product_categories')
      .where('category_id', '=', t.categoryId)
      .execute();
    await addMembership(db, t.scope, foreign.productId, t.categoryId, null);
    await expect(freezeCommerceContext(db, t.scope, [t.promptId])).rejects.toMatchObject({
      status: 400,
    });
    const brandRun = await freezeCommerce(db, t.scope, {
      measured: false,
      promptIds: [t.promptId],
    });
    expect(brandRun).toEqual({
      settings: { commerce_catalog: expect.any(Object) },
      measurement: null,
    });
    await db
      .updateTable('commerce_prompt_targets')
      .set({ approved_at: null })
      .where('id', '=', t.targetId)
      .execute();
    expect(
      (await freezeCommerceContext(db, t.scope, [t.promptId, foreign.promptId])).targets,
    ).toEqual([]);
    await expect(
      freezeCommerceContext(db, { ...t.scope, workspaceId: foreign.workspaceId }, [t.promptId]),
    ).rejects.toMatchObject({ status: 404 });
  });
  it('refuses a measured run over the size one run can keep, and lets a brand run go without the largest target', async () => {
    const t = await seed();
    const limits = policy.commerce;
    const most = limits.frozen_targets_max_bytes;
    const small = await newProduct(db, t.scope, 'https://shop.example/products/small');
    const promptId = await prompt(db, await promptSet(db, t.projectId), 'Which one is small?');
    await db
      .updateTable('commerce_products')
      .set({ attributes: JSON.stringify({ material: 'steel '.repeat(200) }) })
      .where('id', '=', t.productId)
      .execute();
    await db
      .insertInto('commerce_prompt_targets')
      .values({
        id: randomUUID(),
        workspace_id: t.workspaceId,
        project_id: t.projectId,
        prompt_id: promptId,
        target_kind: 'product',
        target_id: small.id,
        template_version: 'test',
        approved_at: new Date(),
        created_at: new Date(),
      })
      .execute();
    const promptIds = [t.promptId, promptId];
    limits.frozen_targets_max_bytes = 1000;
    try {
      await expect(freezeCommerceContext(db, t.scope, promptIds)).rejects.toMatchObject({
        status: 400,
        message: expect.stringContaining('Select smaller categories'),
      });
      const brandRun = await freezeCommerce(db, t.scope, { measured: false, promptIds });
      expect(JSON.parse(brandRun.measurement ?? 'null')).toMatchObject({
        targets: [{ kind: 'product', id: small.id }],
      });
    } finally {
      limits.frozen_targets_max_bytes = most;
    }
    expect((await freezeCommerceContext(db, t.scope, promptIds)).targets).toHaveLength(2);
  });
  it('lets a brand run go without a catalog that is too large, and refuses a measured run', async () => {
    const t = await seed();
    const limits = policy.commerce;
    const most = limits.frozen_identity_max_bytes;
    limits.frozen_identity_max_bytes = 100;
    try {
      const request = { promptIds: [t.promptId] };
      expect(await freezeCommerce(db, t.scope, { ...request, measured: false })).toEqual({
        settings: { catalog_left_out: 'too_large' },
        measurement: null,
      });
      expect(await storedChunks(t)).toEqual([]);
      await expect(freezeCommerceContext(db, t.scope, [t.promptId])).rejects.toMatchObject({
        status: 400,
        message: expect.stringContaining('too many products and category links'),
      });
    } finally {
      limits.frozen_identity_max_bytes = most;
    }
  });
  it('freezes one state of the catalog when products change during the freeze', async () => {
    const t = await seed();
    await newProduct(db, t.scope, 'https://shop.example/products/second');
    await newProduct(db, t.scope, 'https://shop.example/products/third');
    const names = (name: string) =>
      db
        .updateTable('commerce_products')
        .set({ name })
        .where('project_id', '=', t.projectId)
        .execute();
    await names('Before');
    const limits = policy.commerce;
    const rows = limits.freeze_rows;
    limits.freeze_rows = 1;
    let renamed = false;
    const importer: KyselyPlugin = {
      transformQuery: ({ node }) => node,
      async transformResult({ result }) {
        if (!renamed && JSON.stringify(result.rows).includes('Before')) {
          renamed = true;
          await names('After');
        }
        return result;
      },
    };
    try {
      const frozen = await freezeCommerce(db.withPlugin(importer), t.scope, {
        measured: true,
        promptIds: [t.promptId],
      });
      const { revision_id: id } = z
        .object({ revision_id: z.uuid() })
        .parse(frozen.settings.commerce_catalog);
      const shelf = await matchingCatalog(db, t.scope, id);
      expect(renamed).toBe(true);
      expect(shelf?.products.map((row) => row.name)).toEqual(['Before', 'Before', 'Before']);
      const { targets } = await wholeMeasurement(db, t.scope, frozen.measurement);
      const held = targets.flatMap((target) => target.products.map((row) => row.name));
      expect(new Set(held)).toEqual(new Set(['Before']));
    } finally {
      limits.freeze_rows = rows;
    }
  });
  it('reads the page addresses of variants and none of their other text', async () => {
    const t = await seed();
    const page = (at: string, more = {}) => ({
      title: 'Unread title',
      sku: 'S',
      gtin: '',
      price: null,
      url: `https://shop.example/products/tool?variant=${at}`,
      ...more,
    });
    const variants = [
      page('1'),
      page('2', { price: 5, price_max: null, group_id: 'g' }),
      page('3', { price_max: 'dear' }),
      { ...page('4'), price: undefined },
      { ...page('5'), url: '' },
      { url: 'https://shop.example/products/tool?variant=6' },
    ];
    await db
      .updateTable('commerce_products')
      .set({ variants: JSON.stringify(variants) })
      .where('id', '=', t.productId)
      .execute();
    const loaded: string[] = [];
    const recorder: KyselyPlugin = {
      transformQuery: ({ node }) => node,
      transformResult({ result }) {
        loaded.push(JSON.stringify(result.rows));
        return Promise.resolve(result);
      },
    };
    const frozen = await freezeCommerceContext(db.withPlugin(recorder), t.scope, [t.promptId]);
    expect(frozen.targets[0]?.products[0]?.page_urls).toEqual(pageUrls(variants));
    expect(pageUrls(variants)).toHaveLength(2);
    expect(loaded.join('\n')).toContain('variant=2');
    expect(loaded.join('\n')).not.toContain('Unread title');
  });
  it('waits for the launch before it, longer than other locks may take', async () => {
    const t = await seed();
    const order: string[] = [];
    let second = Promise.resolve();
    await db.transaction().execute(async (first) => {
      await lockAuditEnqueue(first, t.workspaceId);
      second = db.transaction().execute(async (trx) => {
        await sql`SET LOCAL lock_timeout = '50ms'`.execute(trx);
        await lockAuditEnqueue(trx, t.workspaceId);
        const { rows } = await sql<{ lock_timeout: string }>`SHOW lock_timeout`.execute(trx);
        order.push(`second, then ${rows[0]?.lock_timeout ?? ''}`);
      });
      await sql`SELECT pg_sleep(0.3)`.execute(first);
      order.push('first');
    });
    await second;
    expect(order).toEqual(['first', 'second, then 50ms']);
  });
  it('reads the categories of each product alone, also before their table is analysed', async () => {
    const t = await seed();
    const products = 500;
    await db.transaction().execute(async (trx) => {
      await sql`create temp table commerce_product_categories
        (like public.commerce_product_categories including all) on commit drop`.execute(trx);
      await sql`
        with added as (
          insert into commerce_products
          select (jsonb_populate_record(p, jsonb_build_object('id', gen_random_uuid(),
            'canonical_url', p.canonical_url || '-' || n))).*
          from commerce_products p, generate_series(1, ${products}) n
          where p.id = ${t.productId} returning id)
        insert into commerce_product_categories
          (id, workspace_id, project_id, product_id, category_id, created_at)
        select gen_random_uuid(), ${t.workspaceId}, ${t.projectId}, added.id,
          case n when 1 then ${t.categoryId} else gen_random_uuid() end, now()
        from added, generate_series(1, 4) n`.execute(trx);
      const frozen = await freezeCommerceContext(trx, t.scope, [t.promptId]);
      expect(frozen.targets[0]?.products).toHaveLength(products);
      const { rows } = await sql<{ read: number }>`
        select (seq_tup_read + idx_tup_fetch)::int as read from pg_stat_xact_user_tables
        where relid = 'pg_temp.commerce_product_categories'::regclass`.execute(trx);
      expect(rows[0]?.read).toBeLessThanOrEqual(products * 8);
    });
  });
  it('freezes the same revision whatever number of products it reads at once', async () => {
    const t = await seed();
    await newProduct(db, t.scope, 'https://shop.example/products/second');
    await newProduct(db, t.scope, 'https://shop.example/products/third');
    const limits = policy.commerce;
    const rows = limits.freeze_rows;
    const whole = await freezeRevision(db, t.scope);
    limits.freeze_rows = 1;
    try {
      expect(await freezeRevision(db, t.scope)).toEqual(whole);
      await newProduct(db, t.scope, 'https://shop.example/products/fourth');
      const next = await freezeRevision(db, t.scope);
      expect(next?.revision_number).toBe(2);
      const shelf = await matchingCatalog(db, t.scope, next!.id);
      expect(shelf?.products.map((row) => row.canonical_url).sort()).toEqual(
        ['fourth', 'second', 'third', 'tool'].map(
          (name) => `https://shop.example/products/${name}`,
        ),
      );
      expect(shelf?.products.find((row) => row.id === t.productId)?.category_ids).toEqual([
        t.categoryId,
      ]);
    } finally {
      limits.freeze_rows = rows;
    }
  });
  it('reads frozen products from the chunks a run and a revision name, of their own project only', async () => {
    const t = await seed();
    const other = await seed();
    const target = { target_kind: 'category', target_id: t.categoryId } as const;
    const facts = { kind: 'category', id: t.categoryId, category: null, approved_competitors: [] };
    const product = (name: string) => ({
      ...{ id: randomUUID(), canonical_url: '', name, brand: 'Acme', gtin: null, sku: null },
      ...{ mpn: null, page_urls: [], attributes: {}, category_ids: [t.categoryId] },
    });
    const products = ['One', 'Two', 'Three'].map(product);
    const chunk = async (scope: typeof t.scope, held: readonly unknown[]) => {
      const id = randomUUID();
      await db
        .insertInto('commerce_frozen_products')
        .values({
          id,
          workspace_id: scope.workspaceId,
          project_id: scope.projectId,
          content_hash: id.replaceAll('-', '').repeat(2),
          products: JSON.stringify(held),
          created_at: new Date(),
        })
        .execute();
      return id;
    };
    const run = async (held: Record<string, unknown>) => {
      const auditId = await fixtures.audit(t, {
        configuration: { commerce_measurement: { targets: [{ ...facts, ...held }] } },
      });
      return frozenTarget(db, { workspaceId: t.workspaceId, auditId }, target);
    };
    const first = await chunk(t.scope, products.slice(0, 2));
    const chunks = [first, await chunk(t.scope, products.slice(2))];
    const copied = await run({ products });
    expect(copied?.products.map((row) => row.name)).toEqual(['One', 'Two', 'Three']);
    expect(await run({ product_chunks: chunks })).toEqual(copied);

    const foreign = await chunk(other.scope, products);
    await expect(run({ product_chunks: [first, foreign] })).rejects.toThrow('not stored');
    const sibling = await chunk(
      { workspaceId: t.workspaceId, projectId: await fixtures.project(t.workspaceId) },
      products,
    );
    await expect(run({ product_chunks: [first, sibling] })).rejects.toThrow('not stored');

    const revision = async (held: Record<string, unknown>, number: number) => {
      const id = randomUUID();
      await db
        .insertInto('commerce_catalog_revisions')
        .values({
          id,
          workspace_id: t.workspaceId,
          project_id: t.projectId,
          revision_number: number,
          identity_snapshot: JSON.stringify({ approved_competitors: [], ...held }),
          identity_hash: String(number),
          source_kind: 'audit',
          source_id: null,
          created_at: new Date(),
        })
        .execute();
      return matchingCatalog(db, t.scope, id);
    };
    const whole = await revision({ products }, 1);
    expect(whole?.products).toHaveLength(3);
    expect(await revision({ product_chunks: chunks }, 2)).toEqual(whole);
    await expect(revision({ product_chunks: [first, sibling] }, 3)).rejects.toThrow('not stored');
  });

  it('keeps one copy of the products that runs share, also when two launches run at once', async () => {
    const t = await seed();
    const [first, second] = await Promise.all([
      freezeCommerceContext(db, t.scope, [t.promptId]),
      freezeCommerceContext(db, t.scope, [t.promptId]),
    ]);
    expect(first).toEqual(second);
    const held = await storedChunks(t);
    expect(held).toHaveLength(2);
    expect(await freezeCommerceContext(db, t.scope, [t.promptId])).toEqual(first);
    expect(await storedChunks(t)).toEqual(held);

    await db
      .updateTable('commerce_products')
      .set({ price: '42' })
      .where('id', '=', t.productId)
      .execute();
    await freezeCommerceContext(db, t.scope, [t.promptId]);
    expect(await storedChunks(t)).toHaveLength(3);
  });
});
