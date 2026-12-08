import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  crawlBudgetsSchema,
  rerunPageResponseSchema,
  siteCrawlSchema,
} from '@citeladder/contracts/site-health';
import { budget, spendBudget } from '../src/abuse/usage.ts';
import { createApp } from '../src/app.ts';
import { TEST_SESSION_COOKIE, sessionToken, testConfig, testDatabase } from './support.ts';
import { controlHarness } from './site-health-control-support.ts';
import type { Tenant } from './visibility-fixtures.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const config = testConfig();
const db = testDatabase(config);
const app = createApp(config, db);
const harness = controlHarness(db);
const { fixtures, allow } = harness;
afterAll(async () => {
  await harness.cleanup();
  await db.destroy();
});

async function request(tenant: Tenant, path: string, method = 'GET', body?: unknown, on = app) {
  return on.request(`/api/v1${path}`, {
    method,
    headers: {
      cookie: `${TEST_SESSION_COOKIE}=${await sessionToken({ sub: tenant.userId, ver: 0 })}`,
      'x-workspace-id': tenant.workspaceId,
      'content-type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function used(tenant: Tenant) {
  const response = await request(tenant, `/projects/${tenant.projectId}/crawl-budgets`);
  const budgets = crawlBudgetsSchema.parse(await response.json());
  return { full: budgets.full_crawls.used, page: budgets.page_crawls.used };
}

async function startCrawl(tenant: Tenant) {
  const response = await request(tenant, '/site-crawls', 'POST', { project_id: tenant.projectId });
  expect(response.status, await response.clone().text()).toBe(201);
  return siteCrawlSchema.parse(await response.json()).id;
}

describe('Site Health crawl budgets', () => {
  it('keeps full crawls and single-page crawls on separate monthly budgets', async () => {
    const seed = await fixtures.crawl();
    await allow(seed, 1);
    const page = await fixtures.page(seed, '/a', {}, { observed: true });
    await fixtures.monitor(seed, [page.id]);
    await db
      .updateTable('projects')
      .set({ website_url: '' })
      .where('id', '=', seed.projectId)
      .execute();
    const full = budget('site_health_full_crawl', {});
    await spendBudget(db, full, seed.workspaceId, { amount: full.limit });

    const refused = await request(seed, '/site-crawls', 'POST', { project_id: seed.projectId });
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({
      error: { code: 'site_health_crawl_budget_exhausted' },
    });
    const rerun = await request(
      seed,
      `/site-crawls/${seed.crawlId}/pages/${page.id}/rerun`,
      'POST',
    );
    expect(rerun.status, await rerun.clone().text()).toBe(202);
    expect(await used(seed)).toEqual({ full: full.limit, page: 1 });

    const { crawl_id: rerunId } = rerunPageResponseSchema.parse(await rerun.json());
    expect((await request(seed, `/site-crawls/${rerunId}/cancel`, 'POST')).status).toBe(200);
    expect(await used(seed)).toEqual({ full: full.limit, page: 0 });
    const pages = budget('site_health_page_crawl', {});
    await spendBudget(db, pages, seed.workspaceId, { amount: pages.limit });
    const pageRefused = await request(
      seed,
      `/site-crawls/${seed.crawlId}/pages/${page.id}/rerun`,
      'POST',
    );
    expect(pageRefused.status).toBe(429);
    expect(await pageRefused.json()).toMatchObject({
      error: { code: 'site_health_crawl_budget_exhausted' },
    });
  });

  it('gives a start back when its crawl is cancelled before any page was fetched, not after', async () => {
    const tenant = await fixtures.tenant({ websiteUrl: 'https://example.test/' });
    await allow(tenant, 2);

    const unfetched = await startCrawl(tenant);
    expect(await used(tenant)).toEqual({ full: 1, page: 0 });
    expect((await request(tenant, `/site-crawls/${unfetched}/cancel`, 'POST')).status).toBe(200);
    expect(await used(tenant)).toEqual({ full: 0, page: 0 });

    const fetched = await startCrawl(tenant);
    const marked = await db
      .updateTable('site_crawl_tasks')
      .set({ status: 'succeeded' })
      .where('crawl_id', '=', fetched)
      .where('task_kind', '=', 'analyze')
      .executeTakeFirstOrThrow();
    expect(marked.numUpdatedRows).toBe(1n);
    expect((await request(tenant, `/site-crawls/${fetched}/cancel`, 'POST')).status).toBe(200);
    expect(await used(tenant)).toEqual({ full: 1, page: 0 });

    const discovered = await startCrawl(tenant);
    const discovery = await db
      .updateTable('site_crawl_tasks')
      .set({ status: 'succeeded' })
      .where('crawl_id', '=', discovered)
      .where('task_kind', 'in', ['discover', 'site_setup'])
      .executeTakeFirstOrThrow();
    expect(discovery.numUpdatedRows).toBeGreaterThan(0n);
    expect((await request(tenant, `/site-crawls/${discovered}/cancel`, 'POST')).status).toBe(200);
    expect(await used(tenant)).toEqual({ full: 2, page: 0 });
  });

  it('gives a start back once when the same crawl is cancelled twice at the same time', async () => {
    const tenant = await fixtures.tenant({ websiteUrl: 'https://example.test/' });
    await allow(tenant, 2);
    await spendBudget(db, budget('site_health_full_crawl', {}), tenant.workspaceId);
    const crawl = await startCrawl(tenant);
    expect(await used(tenant)).toEqual({ full: 2, page: 0 });

    const cancels = await Promise.all([
      request(tenant, `/site-crawls/${crawl}/cancel`, 'POST'),
      request(tenant, `/site-crawls/${crawl}/cancel`, 'POST'),
    ]);

    expect(cancels.map((response) => response.status)).toEqual([200, 200]);
    expect(await used(tenant)).toEqual({ full: 1, page: 0 });
  });

  it('never refuses a start in the development account workspace', async () => {
    const tenant = await fixtures.tenant({ websiteUrl: 'https://example.test/' });
    await allow(tenant, 2);
    const full = budget('site_health_full_crawl', {});
    await spendBudget(db, full, tenant.workspaceId, { amount: full.limit });
    const email = `dev-${tenant.userId}@example.test`;
    const devApp = createApp(testConfig({ DEV_LOGIN_EMAIL: email }), db);
    await db
      .updateTable('users')
      .set({ email, role: 'admin' })
      .where('id', '=', tenant.userId)
      .execute();

    const body = { project_id: tenant.projectId };
    const started = await request(tenant, '/site-crawls', 'POST', body, devApp);
    expect(started.status, await started.clone().text()).toBe(201);
    const path = `/projects/${tenant.projectId}/crawl-budgets`;
    const response = await request(tenant, path, 'GET', undefined, devApp);
    expect(crawlBudgetsSchema.parse(await response.json()).full_crawls).toMatchObject({
      used: full.limit,
      remaining: full.limit,
    });
    const refused = await request(tenant, '/site-crawls', 'POST', { project_id: tenant.projectId });
    expect(refused.status).toBe(429);
  });

  it('lets only one of two simultaneous starts take the last full crawl, and only in its own workspace', async () => {
    const tenant = await fixtures.tenant({ websiteUrl: 'https://example.test/' });
    const other = await fixtures.tenant({ websiteUrl: 'https://example.test/' });
    await Promise.all([allow(tenant, 2), allow(other, 2)]);
    const second = {
      ...tenant,
      projectId: await fixtures.project(tenant.workspaceId, 'https://example.test/'),
    };
    const full = budget('site_health_full_crawl', {});
    await spendBudget(db, full, tenant.workspaceId, { amount: full.limit - 1 });

    const starts = await Promise.all(
      [tenant, second].map((scope) =>
        request(scope, '/site-crawls', 'POST', { project_id: scope.projectId }),
      ),
    );

    expect(starts.map((response) => response.status).toSorted()).toEqual([201, 429]);
    expect(await used(tenant)).toEqual({ full: full.limit, page: 0 });
    expect(await used(other)).toEqual({ full: 0, page: 0 });
    expect((await request(other, `/projects/${tenant.projectId}/crawl-budgets`)).status).toBe(404);
    await startCrawl(other);
    expect(await used(other)).toEqual({ full: 1, page: 0 });
  });
});
