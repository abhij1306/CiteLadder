import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { budget, spendBudget } from '../src/abuse/usage.ts';
import { createReview, resolveCompetitor } from '../src/search-intelligence/reviews.ts';
import { plannedPages } from '../src/search-intelligence/plan.ts';
import { listRuns } from '../src/search-intelligence/reads.ts';
import { jsonObjects, record } from '../src/db/json.ts';
import { insertResearchRun } from './search-intelligence-fixtures.ts';
import { reviewBody } from '../src/routes/search-intelligence-contracts.ts';
import { createSecretCipher } from '../src/integrations/fernet.ts';
import { WorkspaceScope } from '../src/db/workspace-scope.ts';
import { TEST_SESSION_COOKIE, testDatabase, testConfig, sessionToken } from './support.ts';
import { createApp } from '../src/app.ts';
import { VisibilityFixtures } from './visibility-fixtures.ts';

const db = testDatabase(),
  fixtures = new VisibilityFixtures(db),
  key = 'review-test-key';
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});
async function tenant() {
  const t = await fixtures.tenant();
  await db
    .updateTable('projects')
    .set({
      website_url: 'https://www.example.com',
      serp_location_code: 2840,
      serp_language_code: 'en',
    })
    .where('id', '=', t.projectId)
    .execute();
  const id = randomUUID(),
    at = new Date();
  await db
    .insertInto('provider_connections')
    .values({
      id,
      workspace_id: t.workspaceId,
      label: 'DFS',
      transport_provider: 'dataforseo',
      api_key_encrypted: createSecretCipher(key).encrypt(
        JSON.stringify({ login: 'test@example.com', password: 'test' }),
      ),
      base_url: '',
      credential_revision: randomUUID(),
      active: true,
      last_test_status: 'ok',
      created_at: at,
      updated_at: at,
    })
    .execute();
  return {
    ...t,
    scope: { workspace: new WorkspaceScope(t.workspaceId), projectId: t.projectId },
    connectionId: id,
  };
}
describe('atomic Search Intelligence reviews', () => {
  it('serves the complete review path with project authorization and bounded idempotency', async () => {
    const t = await tenant(),
      app = createApp(testConfig({ ENCRYPTION_KEY: key }), db);
    const token = await sessionToken({ sub: t.userId, ver: 0 });
    const url = `/api/v1/projects/${t.projectId}/search-intelligence/reviews`;
    const headers = {
      cookie: `${TEST_SESSION_COOKIE}=${token}`,
      'content-type': 'application/json',
      'Idempotency-Key': 'http-review',
    };
    const response = await app.request(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ datasets: [{ kind: 'footprint' }] }),
    });
    expect(response.status).toBe(201);
    const result = (await response.json()) as { id: string; status: string };
    expect(result.status).toBe('reviewed');
    const replay = await app.request(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ datasets: [{ kind: 'footprint' }] }),
    });
    expect(((await replay.json()) as { id: string }).id).toBe(result.id);
    expect(
      (
        await app.request(url, {
          method: 'POST',
          headers: { ...headers, 'Idempotency-Key': '' },
          body: JSON.stringify({ datasets: [{ kind: 'footprint' }] }),
        })
      ).status,
    ).toBe(422);
    const other = await tenant();
    expect(
      (
        await app.request(`/api/v1/projects/${other.projectId}/search-intelligence/reviews`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ datasets: [{ kind: 'footprint' }] }),
        })
      ).status,
    ).toBe(404);
    await db
      .updateTable('workspace_members')
      .set({ role: 'viewer' })
      .where('workspace_id', '=', t.workspaceId)
      .where('user_id', '=', t.userId)
      .execute();
    expect(
      (
        await app.request(url, {
          method: 'POST',
          headers,
          body: JSON.stringify({ datasets: [{ kind: 'footprint' }] }),
        })
      ).status,
    ).toBe(403);
  });
  it('freezes one quoted paged plan under competing idempotent reviews', async () => {
    const t = await tenant(),
      input = reviewBody.parse({
        datasets: [{ kind: 'ranking_keywords', depth: 1001 }],
        save_as_defaults: true,
      });
    const runs = await Promise.all(
      [1, 2].map(() => createReview(db, t.scope, t.userId, 'same-review', input, key)),
    );
    expect(runs[0]?.id).toBe(runs[1]?.id);
    expect(runs[0]).toMatchObject({ status: 'reviewed', planned_calls: 2, planned_rows: 1001 });
    expect(Number(runs[0]?.estimated_cost_usd)).toBe(0.14412);
    expect(runs[0]?.call_plan.map((item) => (item.request as { offset: number }).offset)).toEqual([
      0, 1000,
    ]);
    await db
      .updateTable('projects')
      .set({ website_url: 'https://later.example.org' })
      .where('id', '=', t.projectId)
      .execute();
    const replay = await createReview(db, t.scope, t.userId, 'same-review', input, key);
    expect(replay.frozen_scope.owned_target).toMatchObject({ origin: 'https://www.example.com' });
    const foreign = await tenant();
    await expect(
      createReview(
        db,
        foreign.scope,
        foreign.userId,
        'foreign',
        reviewBody.parse({ connection_id: t.connectionId, datasets: [{ kind: 'footprint' }] }),
        key,
      ),
    ).rejects.toMatchObject({ code: 'dataforseo_connection_required' });
  });
  it('stores one plan entry per request, which a runner can follow page by page', async () => {
    const t = await tenant();
    const review = await createReview(
      db,
      t.scope,
      t.userId,
      'paged',
      reviewBody.parse({
        research_scope: 'exact_host',
        datasets: [
          { kind: 'footprint' },
          { kind: 'ranking_keywords', depth: 2500, order: 'traffic', min_volume: 10 },
          { kind: 'backlink_summary' },
          { kind: 'referring_domains', depth: 1001 },
        ],
      }),
      key,
    );
    const { call_plan: stored } = await db
      .selectFrom('search_intelligence_runs')
      .select('call_plan')
      .where('id', '=', review.id)
      .executeTakeFirstOrThrow();
    const pages = jsonObjects(stored, 'call_plan');
    const steps = pages.map((page, sequence) => {
      const request = record(page.request);
      const more = pages.slice(sequence + 1).some((next) => next.dataset_key === page.dataset_key);
      return [
        page.dataset_kind,
        page.page,
        request.limit,
        request.offset,
        page.estimated_cost_usd,
        more,
      ];
    });
    expect(steps).toEqual([
      ['footprint', 0, 1, 0, '0.01212', false],
      ['ranking_keywords', 0, 1000, 0, '0.132', true],
      ['ranking_keywords', 1, 1000, 1000, '0.132', true],
      ['ranking_keywords', 2, 500, 2000, '0.072', false],
      ['backlink_summary', 0, undefined, undefined, '0.024036', false],
      ['referring_domains', 0, 1000, 0, '0.06', true],
      ['referring_domains', 1, 1, 1000, '0.024036', false],
    ]);
    expect(plannedPages(pages.filter((page) => page.page === 0))).toEqual(pages);
    expect(review).toMatchObject({ planned_calls: 7, call_plan: pages });
    expect(
      review.planned_datasets?.map((row) => [
        row.dataset_kind,
        row.requests,
        row.estimated_cost_usd,
      ]),
    ).toEqual([
      ['footprint', 1, '0.012120'],
      ['ranking_keywords', 3, '0.336000'],
      ['backlink_summary', 1, '0.024036'],
      ['referring_domains', 2, '0.084036'],
    ]);
  });
  it('limits the requests of one analysis and of one page of runs', async () => {
    const t = await tenant();
    const analysis = (id: string, extra: object[]) =>
      createReview(
        db,
        t.scope,
        t.userId,
        id,
        reviewBody.parse({
          datasets: [{ kind: 'ranking_keywords', depth: 1_000_000 }, ...extra],
        }),
        key,
      );
    const largest = await analysis('largest', []);
    expect(largest).toMatchObject({ planned_calls: 1000 });
    await expect(analysis('larger', [{ kind: 'footprint' }])).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('needs 1001 requests and one analysis can make 1000'),
    });
    for (const [hour, planned_calls] of [2000, 2500, 2500, 5001].entries())
      await insertResearchRun(db, t, t.connectionId, {
        planned_calls,
        created_at: new Date(Date.UTC(2020, 0, 1, 12 - hour)),
      });
    const list = async (offset: number, limit: number) =>
      (await listRuns(db, t.scope, { offset, limit })).map((run) => run.planned_calls);
    await expect(list(0, 25)).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('Ask again with limit=2.'),
    });
    expect(await list(0, 2)).toEqual([2000, 2500]);
    expect(await list(1, 2)).toEqual([2500, 2500]);
    expect(await list(3, 25)).toEqual([5001]);
    expect(await list(4, 25)).toEqual([]);
  });
  it('reads a competitor website only for an exact host, with no project lock, and rejects a changed saved competitor', async () => {
    const t = await tenant(),
      competitorId = randomUUID();
    await db
      .insertInto('competitors')
      .values({
        id: competitorId,
        workspace_id: t.workspaceId,
        project_id: t.projectId,
        name: 'Competitor',
        aliases: JSON.stringify([]),
        domains: JSON.stringify(['example.org']),
        logo_asset_id: null,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .execute();
    const broad = await createReview(
      db,
      t.scope,
      t.userId,
      'broad-scope',
      reviewBody.parse({ datasets: [{ kind: 'missing_keywords', competitor_id: competitorId }] }),
      key,
      {
        resolve: async () => {
          throw new Error('The default scope reads no competitor website');
        },
      },
    );
    expect(broad.status).toBe('reviewed');
    const input = reviewBody.parse({
      research_scope: 'exact_host',
      datasets: [{ kind: 'missing_keywords', competitor_id: competitorId }],
    });
    const env = { ABUSE_COMPETITOR_HOST_CHECK_LIMIT: '1' };
    await spendBudget(db, budget('competitor_host_check', env), t.workspaceId);
    await expect(
      createReview(db, t.scope, t.userId, 'checked-too-often', input, key, { env }),
    ).rejects.toMatchObject({ status: 429 });
    await expect(
      createReview(db, t.scope, t.userId, 'changed-target', input, key, {
        resolve: async (target) => {
          await db.transaction().execute(async (trx) => {
            await trx
              .selectFrom('projects')
              .select('id')
              .where('id', '=', t.projectId)
              .forUpdate()
              .execute();
            await trx
              .updateTable('competitors')
              .set({ domains: JSON.stringify(['example.net']) })
              .where('id', '=', competitorId)
              .execute();
          });
          return target;
        },
      }),
    ).rejects.toMatchObject({ code: 'target_changed' });
    expect(
      await db
        .selectFrom('search_intelligence_runs')
        .select('id')
        .where('workspace_id', '=', t.workspaceId)
        .execute(),
    ).toHaveLength(1);
  });
});

describe('competitor website confirmation', () => {
  const saved = {
    identity: 'rival',
    label: 'Rival',
    registrable_domain: 'rival.com',
    hostname: 'rival.com',
    origin: 'https://rival.com',
    source_kind: 'competitor' as const,
  };
  it('takes the host the website answers on, even when refused, and names the competitor it cannot reach', async () => {
    const refused = await resolveCompetitor(saved, async () => ({
      url: 'https://www.rival.com/',
      status: 403,
      contentType: 'text/html',
      body: Buffer.alloc(0),
    }));
    expect(refused.hostname).toBe('www.rival.com');
    await expect(
      resolveCompetitor(saved, async () => {
        throw new Error('timeout');
      }),
    ).rejects.toMatchObject({
      code: 'unsupported_target',
      message: 'Could not find the exact host of Rival; use the Domain + subdomains scope',
    });
  });
});
