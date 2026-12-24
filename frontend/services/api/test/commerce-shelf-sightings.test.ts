import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { testDatabase } from './support.ts';
import { VisibilityFixtures } from './visibility-fixtures.ts';
import { carousel, carouselAnswer, carouselCard } from './commerce-answer-fixtures.ts';
import { cleanupShelf, shelfAudit } from './commerce-shelf-support.ts';
import { AuditQueue } from '../src/queue/audit-queue.ts';
import { persistExecutionSuccess } from '../src/audits/result-persistence.ts';
import { findOrCreateCandidate, KnownCandidates } from '../src/commerce/competitor-identity.ts';
import { prepareShelfExecution } from '../src/commerce/shelf.ts';
import type { ShelfResolver } from '../src/commerce/shelf-parsing.ts';

const db = testDatabase(),
  fixtures = new VisibilityFixtures(db);
const tasks: string[] = [],
  workspaces: string[] = [];
afterEach(() => cleanupShelf(db, fixtures, { tasks, workspaces }));
afterAll(async () => {
  await db.destroy();
});
const shoeAudit = (repetitions: number) =>
  shelfAudit(db, fixtures, workspaces, { repetitions, auditScope: 'commerce' });

describe('Commerce shelf sightings', () => {
  it('records a brand-only span as a brand mention and no bare answer link as a merchant', async () => {
    const { t, auditId } = await shoeAudit(1);
    const queue = new AuditQueue(db, 120);
    const [claim] = await queue.claim('brand-worker', 1, { workspaceId: t.workspaceId, auditId });
    const marked = await queue.markRunning(claim!, claim!.lease_owner);
    const task = marked!.task;
    tasks.push(task.id);
    const result = carouselAnswer(task, carousel([]));
    result.answer_text = [
      '1. Mostly shoes: Acme or Ekster',
      '2. **Rival Pacer**: [Pacer review](https://www.youtube.com/watch?v=x) · [Shop](https://rival.example/products/pacer)',
    ].join('\n');
    const derive = await prepareShelfExecution(db, task, result, null);
    await persistExecutionSuccess(db, task, claim!.lease_owner, result, derive);
    const rows = await db
      .selectFrom('commerce_recommendation_observations')
      .select(['classification', 'product_id', 'observed_brand', 'observed_title', 'merchant_url'])
      .where('workspace_id', '=', t.workspaceId)
      .where('task_id', '=', task.id)
      .orderBy('rank')
      .execute();
    expect(rows.map(Object.values)).toEqual([
      ['brand_mention', null, 'Acme', 'Acme', ''],
      ['unresolved', null, '', '', ''],
    ]);
  });
  it('prices only an item its span names alone, stores text items as recommendations, and fills a page URL seen later', async () => {
    const { t, auditId } = await shoeAudit(2);
    const queue = new AuditQueue(db, 120);
    const claims = await queue.claim('price-worker', 2, { workspaceId: t.workspaceId, auditId });
    const answers = [
      ['1. **Nova** or **Kite** wallets — $80', '2. **Nova Solo** — $95: list price'].join('\n'),
      '1. **Nova Solo** — [Shop](https://nova.example/products/solo)',
    ];
    const resolver: ShelfResolver = {
      model: 'fixture',
      resolve: async (spans) => ({
        recommendations: spans.flatMap((span, index): Record<string, unknown>[] =>
          span.includes('Kite')
            ? [
                { span: index, kind: 'brand', title: 'Nova', surface_kind: 'shopping_result' },
                { span: index, kind: 'brand', title: 'Kite' },
              ]
            : [
                {
                  span: index,
                  title: 'Solo',
                  brand: 'Nova',
                  product_url: span.includes('https') ? 'https://nova.example/products/solo' : '',
                },
              ],
        ),
      }),
    };
    const taskIds: string[] = [];
    for (const [index, claim] of claims.entries()) {
      const marked = await queue.markRunning(claim, claim.lease_owner);
      const task = marked!.task;
      tasks.push(task.id);
      taskIds.push(task.id);
      const result = carouselAnswer(task, carousel([]));
      result.answer_text = answers[index]!;
      const derive = await prepareShelfExecution(db, task, result, resolver);
      await persistExecutionSuccess(db, task, claim.lease_owner, result, derive);
    }
    const rows = await db
      .selectFrom('commerce_recommendation_observations')
      .select([
        'task_id',
        'observed_title',
        'observed_price',
        'surface_kind',
        'competitor_candidate_id',
      ])
      .where('workspace_id', '=', t.workspaceId)
      .where('audit_id', '=', auditId)
      .orderBy('observed_title')
      .execute();
    expect(
      rows
        .filter((row) => row.task_id === taskIds[0])
        .map((row) => [row.observed_title, row.observed_price, row.surface_kind]),
    ).toEqual([
      ['Kite', null, 'recommendation'],
      ['Nova', null, 'recommendation'],
      ['Solo', '95.00', 'recommendation'],
    ]);
    const solo = await db
      .selectFrom('commerce_competitor_candidates')
      .select(['id', 'canonical_url'])
      .where('workspace_id', '=', t.workspaceId)
      .where('product_name', '=', 'Solo')
      .execute();
    expect(solo).toEqual([
      { id: expect.any(String), canonical_url: 'https://nova.example/products/solo' },
    ]);
    expect(
      rows.filter((row) => row.observed_title === 'Solo').map((row) => row.competitor_candidate_id),
    ).toEqual([solo[0]!.id, solo[0]!.id]);
  });
  it('reads the known competitors once for an answer and finds what the answer itself added', async () => {
    const { t } = await shoeAudit(1);
    const scope = { workspaceId: t.workspaceId, projectId: t.projectId };
    const read: string[] = [];
    const counting = db.withPlugin({
      transformQuery({ node }) {
        return node;
      },
      transformResult({ result }) {
        for (const row of result.rows)
          if (typeof row.product_name === 'string') read.push(row.product_name);
        return Promise.resolve(result);
      },
    });
    const observed = (title: string, brand = '') => ({ title, brand, evidence: {} });
    await findOrCreateCandidate(db, scope, null, observed('Kite Wallet'), '');
    const page = 'https://nova.example/products/solo';
    const found = await counting.transaction().execute(async (trx) => {
      const ctx = { ...scope, candidates: new KnownCandidates() };
      const solo = await findOrCreateCandidate(trx, ctx, null, observed('Nova Solo'), '');
      const linked = await findOrCreateCandidate(trx, ctx, null, observed('The Nova Solo'), page);
      const kite = await findOrCreateCandidate(
        trx,
        ctx,
        null,
        observed('Kite Wallets', 'Kite'),
        '',
      );
      const other = await findOrCreateCandidate(trx, ctx, null, observed('Ridge'), page);
      return { solo, linked, kite, other };
    });
    expect(found.linked).toMatchObject({ id: found.solo.id, canonical_url: page });
    expect(found.other.id).toBe(found.solo.id);
    expect(found.kite.product_name).toBe('Kite Wallet');
    expect(read.filter((name) => name === 'Kite Wallet')).toHaveLength(2);
  });
  it("stores no merchant link for an answer engine's own card URL and keeps the seller name", async () => {
    const { t, auditId } = await shoeAudit(1);
    const queue = new AuditQueue(db, 120);
    const [claim] = await queue.claim('engine-card-worker', 1, {
      workspaceId: t.workspaceId,
      auditId,
    });
    const marked = await queue.markRunning(claim!, claim!.lease_owner);
    const task = marked!.task;
    tasks.push(task.id);
    const result = carouselAnswer(
      task,
      carousel([
        carouselCard({
          title: 'Kite Swimsuit',
          url: 'https://chatgpt.com/?hints=search&q=Kite+Swimsuit&utm_source=chatgpt.com',
          product_id: 'kite-swim',
          merchants: 'Kmart',
        }),
        carouselCard({
          title: 'Kite Towel',
          url: 'https://www.kmart.com.au/product/kite-towel',
          product_id: 'kite-towel',
          merchants: 'Kmart',
        }),
      ]),
    );
    const derive = await prepareShelfExecution(db, task, result, null);
    await persistExecutionSuccess(db, task, claim!.lease_owner, result, derive);
    const rows = await db
      .selectFrom('commerce_recommendation_observations')
      .select(['merchant_url', 'merchant_domain', 'observed_merchant_name'])
      .where('workspace_id', '=', t.workspaceId)
      .where('task_id', '=', task.id)
      .where('surface_kind', '=', 'shopping_result')
      .orderBy('rank')
      .execute();
    expect(rows.map(Object.values)).toEqual([
      ['', '', 'Kmart'],
      ['https://www.kmart.com.au/product/kite-towel', 'www.kmart.com.au', 'Kmart'],
    ]);
    const candidates = await db
      .selectFrom('commerce_competitor_candidates')
      .select('canonical_url')
      .where('workspace_id', '=', t.workspaceId)
      .execute();
    expect(candidates).toEqual([{ canonical_url: 'https://www.kmart.com.au/product/kite-towel' }]);
  });
  it("records a card line's store and rating, no editorial link as a merchant, and Google AI Mode cards", async () => {
    const { t, auditId } = await shoeAudit(1);
    const queue = new AuditQueue(db, 120);
    const [claim] = await queue.claim('card-line-worker', 1, {
      workspaceId: t.workspaceId,
      auditId,
    });
    const marked = await queue.markRunning(claim!, claim!.lease_owner);
    const task = marked!.task;
    tasks.push(task.id);
    const result = carouselAnswer(task, carousel([]));
    result.answer_text = [
      '1. **Ridge Founder Spec Aluminum Wallet** — $95.00 · Ridge · 4.8/5 (53280 reviews)',
      '2. **Bellroy Slim Sleeve Wallet** · Best slim leather wallet — $79.00 · Vixen & Beard + others · Rating 4.8/5 (537 reviews)',
      '3. **Rival Pacer**: [Best wallets](https://gear43.com/best-minimalist-wallets/) · [Picks](https://www.travelandleisure.com/style/best-travel-wallets) · [Video](https://www.youtube.com/watch?v=x)',
    ].join('\n');
    result.provider_metadata = {
      raw_body: {
        kind: 'stored',
        bytes: 1,
        body: {
          inlineProducts: [
            {
              price: { raw: '$85.00', value: 85, currency: 'USD' },
              store: 'Bellroy',
              title: 'Bellroy Slim Sleeve',
              rating: 4.79,
              position: 1,
              productLink: 'https://www.google.com/search?ibp=oshop&prds=productDocid:149',
              productDocid: '14957844027563309416',
            },
            {
              price: { value: 60, currency: 'USD' },
              store: 'SlimFold Wallet',
              title: 'SlimFold MICRO',
              position: 2,
            },
          ],
        },
      },
    };
    const items: Record<string, Record<string, string>> = {
      Ridge: { title: 'Founder Spec Aluminum Wallet', brand: 'Ridge' },
      Bellroy: { title: 'Slim Sleeve Wallet', brand: 'Bellroy' },
      Rival: {
        title: 'Pacer',
        brand: 'Rival',
        merchant_url: 'https://gear43.com/best-minimalist-wallets/',
      },
    };
    const resolver: ShelfResolver = {
      model: 'fixture',
      resolve: async (spans) => ({
        recommendations: spans.flatMap((span, index) =>
          Object.entries(items).flatMap(([key, item]) =>
            span.includes(key) ? [{ span: index, ...item }] : [],
          ),
        ),
      }),
    };
    const derive = await prepareShelfExecution(db, task, result, resolver);
    await persistExecutionSuccess(db, task, claim!.lease_owner, result, derive);
    const rows = await db
      .selectFrom('commerce_recommendation_observations')
      .select([
        'surface_kind',
        'observed_title',
        'observed_merchant_name',
        'merchant_domain',
        'observed_price',
        'observed_rating',
        'observed_review_count',
      ])
      .where('workspace_id', '=', t.workspaceId)
      .where('task_id', '=', task.id)
      .orderBy('surface_kind')
      .orderBy('rank')
      .execute();
    expect(rows.map(Object.values)).toEqual([
      ['recommendation', 'Founder Spec Aluminum Wallet', 'Ridge', '', '95.00', '4.80', 53280],
      ['recommendation', 'Slim Sleeve Wallet', 'Vixen & Beard', '', '79.00', '4.80', 537],
      ['recommendation', 'Pacer', null, '', null, null, null],
      ['shopping_result', 'Bellroy Slim Sleeve', 'Bellroy', '', '85.00', '4.79', null],
      ['shopping_result', 'SlimFold MICRO', 'SlimFold Wallet', '', '60.00', null, null],
    ]);
    const candidates = await db
      .selectFrom('commerce_competitor_candidates')
      .select('product_name')
      .where('workspace_id', '=', t.workspaceId)
      .execute();
    expect(candidates.map((row) => row.product_name).sort()).toEqual([
      'Bellroy Slim Sleeve',
      'Founder Spec Aluminum Wallet',
      'Pacer',
      'Slim Sleeve Wallet',
      'SlimFold MICRO',
    ]);
  });
});
