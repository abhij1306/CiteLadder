import { randomUUID } from 'node:crypto';
import {
  aeoReadinessSchema,
  architectureSchema,
  changeSummarySchema,
  issueHistoryPageSchema,
  latestCrawlIssuesPageSchema,
  latestCrawlPagesPageSchema,
  pagesPageSchema,
  pageDetailSchema,
  siteCrawlEventSchema,
  siteHealthDashboardSchema,
  siteHealthOverviewSchema,
  siteIssueDetailSchema,
  siteIssuesPageSchema,
} from '@citeladder/contracts/site-health';
import { CompiledQuery, sql } from 'kysely';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { createApp } from '../src/app.ts';
import { policy } from '../src/config.ts';
import { issueGroupId } from '../src/site-health/reads/rules.ts';
import { issueDetail } from '../src/site-health/reads/issues.ts';
import { contentHandoff } from '../src/site-health/reads/content-handoff.ts';
import { refreshIssueCurrency } from '../src/site-health/issue-currency.ts';
import { loadCrawl } from '../src/site-health/reads/crawl.ts';
import { canonicalIdentity } from '../src/site-health/url-identity.ts';
import { latestLinkCrawl } from '../src/site-health/internal-link-runs.ts';
import { crawlability, siteSnapshot } from '../src/mcp/evidence-site.ts';
import { resolveCrawl } from '../src/opportunities/sources.ts';
import { record } from '../src/db/json.ts';
import { encodeKeysetCursor } from '../src/http/keyset-cursor.ts';
import { recordStatements } from './statement-log.ts';
import { TEST_SESSION_COOKIE, sessionToken, testConfig, testDatabase } from './support.ts';
import { SiteFixtures, type SiteSeed } from './site-health-fixtures.ts';
import { readFixtures, type Page } from './site-health-read-support.ts';
import type { Tenant } from './visibility-fixtures.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const config = testConfig();
const db = testDatabase(config);
const app = createApp(config, db);
const fixtures = new SiteFixtures(db);

afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

async function get(tenant: Tenant, path: string, headers: Record<string, string> = {}) {
  return app.request(`/api/v1${path}`, {
    headers: {
      cookie: `${TEST_SESSION_COOKIE}=${await sessionToken({ sub: tenant.userId, ver: 0 })}`,
      'x-workspace-id': tenant.workspaceId,
      ...headers,
    },
  });
}
async function json<Schema extends z.ZodType>(
  tenant: Tenant,
  path: string,
  schema: Schema,
): Promise<z.infer<Schema>> {
  const response = await get(tenant, path);
  expect(response.status, await response.clone().text()).toBe(200);
  return schema.parse(await response.json());
}

const { observe, page, issue } = readFixtures(db, fixtures);

async function monitor(seed: SiteSeed, siteUrlId: string) {
  const now = new Date();
  await db
    .insertInto('monitored_site_urls')
    .values({
      id: randomUUID(),
      workspace_id: seed.workspaceId,
      project_id: seed.projectId,
      profile_id: seed.profileId,
      site_url_id: siteUrlId,
      active: true,
      selection_source: 'bootstrap',
      selected_at: now,
      created_at: now,
      updated_at: now,
    })
    .execute();
}

async function siteIssue(
  seed: SiteSeed,
  root: Page,
  pages: readonly Page[],
  ruleId: string,
  evidence: object = {},
) {
  const evaluationId = await issue(seed, root, ruleId, evidence);
  for (const other of pages)
    await db
      .updateTable('site_page_analyses')
      .set({
        source_evaluation_ids: sql<
          string[]
        >`array_append(source_evaluation_ids, ${evaluationId}::uuid)`,
      })
      .where('id', '=', other.analysisId)
      .execute();
  await refreshIssueCurrency(db, await loadCrawl(db, seed.workspaceId, seed.crawlId));
}

async function architectureIssue(seed: SiteSeed, root: Page, ruleId: string) {
  const rule = policy.site_health.rule_catalog.find((item) => item.rule_id === ruleId)!;
  const architectureId = randomUUID();
  await db
    .insertInto('site_observed_architectures')
    .values({
      id: architectureId,
      workspace_id: seed.workspaceId,
      project_id: seed.projectId,
      crawl_id: seed.crawlId,
      source_snapshot_id: await fixtures.snapshot(seed, 'complete'),
      coverage_state: 'complete',
      page_count: 1,
      hierarchy: '[]',
      internal_linking: '{}',
      page_kinds: '[]',
      architecture_formula_version: 'fixture',
      archetype_policy_version: 'fixture',
      analyzer_version: 'fixture',
      extractor_version: 'fixture',
      rule_version: 'fixture',
      created_at: new Date(),
    })
    .execute();
  const { source_evaluation_ids: named } = await db
    .selectFrom('site_page_analyses')
    .select('source_evaluation_ids')
    .where('id', '=', root.analysisId)
    .executeTakeFirstOrThrow();
  const evaluationId = await fixtures.evaluation(seed, root, ruleId, 'missing');
  await db
    .updateTable('site_rule_evaluations')
    .set({ source_architecture_id: architectureId })
    .where('id', '=', evaluationId)
    .execute();
  await db
    .updateTable('site_page_analyses')
    .set({ source_evaluation_ids: named })
    .where('id', '=', root.analysisId)
    .execute();
  await db
    .insertInto('site_issues')
    .values({
      id: randomUUID(),
      workspace_id: seed.workspaceId,
      project_id: seed.projectId,
      crawl_id: seed.crawlId,
      site_url_id: root.id,
      analysis_id: root.analysisId,
      evaluation_id: evaluationId,
      source_artifact_id: root.artifactId,
      rule_id: ruleId,
      rule_version: rule.rule_version,
      dimension: rule.dimension,
      category: rule.category,
      severity: rule.severity,
      description: rule.description,
      remediation: rule.remediation,
      evidence: '{}',
      analyzer_version: policy.site_health.versions.analyzer,
      is_current: true,
      created_at: new Date(),
    })
    .execute();
}

const byUrl = (items: { normalized_url: string; analysis_status: string; error_code: string }[]) =>
  Object.fromEntries(items.map((item) => [new URL(item.normalized_url).pathname, item]));

describe('page projections', () => {
  it('bounds detail evaluations in severity and rule order, including the highest severity at the end', async () => {
    const seed = await fixtures.crawl();
    const target = await page(seed, '/bounded');
    const baseId = await fixtures.evaluation(seed, target, 'technical.https', 'satisfied');
    const base = await db
      .selectFrom('site_rule_evaluations')
      .selectAll()
      .where('id', '=', baseId)
      .executeTakeFirstOrThrow();
    const rows = Array.from(
      { length: policy.site_health.reads.max_detail_evaluations + 1 },
      (_, i) => ({
        ...base,
        id: randomUUID(),
        rule_id: `fixture.${String(i).padStart(4, '0')}`,
        severity: i === policy.site_health.reads.max_detail_evaluations ? 'critical' : 'low',
      }),
    );
    await db.insertInto('site_rule_evaluations').values(rows).execute();
    await db
      .updateTable('site_page_analyses')
      .set({ source_evaluation_ids: rows.map((row) => row.id).reverse() })
      .where('id', '=', target.analysisId)
      .execute();
    const detail = await json(
      seed,
      `/site-crawls/${seed.crawlId}/pages/${target.id}`,
      pageDetailSchema,
    );
    expect(detail.evaluations.map((row) => row.id)).toEqual([
      rows.at(-1)!.id,
      ...rows.slice(0, policy.site_health.reads.max_detail_evaluations - 1).map((row) => row.id),
    ]);
  });

  it('report a page never analyzed as having no facts, never zero headings, words or links', async () => {
    const seed = await fixtures.crawl();
    const analyzed = await page(seed, '/analyzed', {
      facts: {
        headings: { h1_count: 1, counts: { h1: 1, h2: 2 } },
        body: { word_count: 240 },
        links: { anchors: [{ is_internal: true }, { is_internal: false }] },
      },
    });
    const pending = await fixtures.analyzable(seed, '/pending');
    await observe(seed, pending.siteUrlId);

    const read = (siteUrlId: string) =>
      json(seed, `/site-crawls/${seed.crawlId}/pages/${siteUrlId}`, pageDetailSchema);
    expect((await read(analyzed.id)).facts).toMatchObject({
      h1_count: 1,
      heading_count: 3,
      word_count: 240,
      internal_link_count: 1,
      external_link_count: 1,
      image_count: null,
      image_missing_alt_count: null,
    });
    const never = await read(pending.siteUrlId);
    expect(never.analysis_status).not.toBe('completed');
    expect(never.facts).toBeNull();
  });

  it('serve the current crawl’s pages by project, named with that crawl and its status', async () => {
    const empty = await fixtures.tenant({ websiteUrl: 'https://example.test/' });
    expect((await get(empty, `/projects/${empty.projectId}/site-health/pages`)).status).toBe(404);
    const seed = await fixtures.crawl('partially_completed');
    for (const [status, configuration, offset] of [
      ['completed', { page_rerun: true }, 60_000],
      ['running', {}, 120_000],
    ] as const)
      await fixtures.sibling(seed, {
        status,
        configuration: JSON.stringify(configuration),
        created_at: new Date(Date.now() + offset),
      });
    await page(seed, '/');
    const blocked = await page(seed, '/robots', { current: false });
    await db
      .updateTable('site_crawl_tasks')
      .set({ status: 'failed', error_code: 'robots_denied' })
      .where('id', '=', blocked.taskId)
      .execute();

    const body = await json(
      seed,
      `/projects/${seed.projectId}/site-health/pages?status=error_or_blocked`,
      latestCrawlPagesPageSchema,
    );
    expect(body).toMatchObject({ crawl_id: seed.crawlId, crawl_status: 'partially_completed' });
    expect(body.items.map((item) => new URL(item.normalized_url).pathname)).toEqual(['/robots']);
  });

  it('derive presentation status in SQL, so a status filter pages without gaps', async () => {
    const seed = await fixtures.crawl('running');
    await page(seed, '/');
    const fail = async (path: string, code: string) => {
      const row = await page(seed, path, { current: false });
      await db
        .updateTable('site_crawl_tasks')
        .set({ status: 'failed', error_code: code })
        .where('id', '=', row.taskId)
        .execute();
    };
    await fail('/robots', 'robots_denied');
    await fail('/rejected', 'url_admission_rejected');
    await fail('/broken', 'http_5xx');
    for (const path of ['/waiting', '/ignored']) {
      const row = await page(seed, path, { current: false });
      await db
        .updateTable('site_crawl_tasks')
        .set({ task_kind: 'site_setup' })
        .where('id', '=', row.taskId)
        .execute();
      if (path === '/waiting') await monitor(seed, row.id);
    }
    const alias = await page(seed, '/alias', { current: false });
    await db
      .updateTable('site_urls')
      .set({
        corpus_disposition: 'exclude',
        disposition_reason: policy.site_health.crawl.exclusions.duplicate,
      })
      .where('id', '=', alias.id)
      .execute();

    const pages = byUrl(
      (await json(seed, `/site-crawls/${seed.crawlId}/pages`, pagesPageSchema)).items,
    );
    expect(pages['/']).toMatchObject({ analysis_status: 'completed', error_code: '' });
    expect(pages['/robots']).toMatchObject({
      analysis_status: 'blocked',
      error_code: 'robots_denied',
    });
    expect(pages['/rejected']).toMatchObject({
      analysis_status: 'blocked',
      error_code: 'url_admission_rejected',
    });
    expect(pages['/broken']).toMatchObject({ analysis_status: 'error', error_code: 'http_5xx' });
    expect(pages['/waiting']!.analysis_status).toBe('pending');
    expect(pages['/ignored']!.analysis_status).toBe('not_selected');

    const failures: string[] = [];
    let cursor = '';
    do {
      const body = await json(
        seed,
        `/site-crawls/${seed.crawlId}/pages?status=error_or_blocked&limit=1${cursor}`,
        pagesPageSchema,
      );
      expect(body.items).toHaveLength(1);
      failures.push(new URL(body.items[0]!.normalized_url).pathname);
      cursor = body.next_cursor ? `&cursor=${body.next_cursor}` : '';
    } while (cursor);
    expect(failures.sort()).toEqual(['/broken', '/rejected', '/robots']);

    await db
      .updateTable('site_crawls')
      .set({ status: 'completed' })
      .where('id', '=', seed.crawlId)
      .execute();
    const terminal = byUrl(
      (await json(seed, `/site-crawls/${seed.crawlId}/pages`, pagesPageSchema)).items,
    );
    expect(terminal['/waiting']).toMatchObject({
      analysis_status: 'not_measured',
      error_code: '',
      web_fundamentals_state: 'not_measured',
      aeo_measurement_state: 'not_measured',
    });
    const duplicate = await json(
      seed,
      `/site-crawls/${seed.crawlId}/pages/${alias.id}`,
      pageDetailSchema,
    );
    expect(duplicate).toMatchObject({
      analysis_status: 'not_measured',
      error_code: policy.site_health.crawl.exclusions.duplicate,
      web_fundamentals_state: 'excluded',
      aeo_measurement_state: 'excluded',
      aeo_measurement_reason: policy.site_health.crawl.exclusions.duplicate,
    });
  });

  it('search a crawl’s pages by URL, case-insensitively, binding the cursor to the search', async () => {
    const seed = await fixtures.crawl();
    await page(seed, '/');
    await page(seed, '/bags/tote');
    await page(seed, '/bags/clutch');
    const search = async (query: string) =>
      json(seed, `/site-crawls/${seed.crawlId}/pages?${query}`, pagesPageSchema);

    const bags = await search('query=%2FBAGS%2F&sort=url');
    expect(bags.items.map((item) => new URL(item.normalized_url).pathname)).toEqual([
      '/bags/clutch',
      '/bags/tote',
    ]);
    expect((await search('query=no-such-page')).items).toEqual([]);
    const first = await search('query=bags&sort=url&limit=1');
    const replayed = await get(
      seed,
      `/site-crawls/${seed.crawlId}/pages?query=tote&sort=url&limit=1&cursor=${first.next_cursor}`,
    );
    expect(replayed.status).toBe(400);
    const outsider = await fixtures.crawl();
    expect((await get(outsider, `/site-crawls/${seed.crawlId}/pages?query=bags`)).status).toBe(404);
  });

  it('name each of a page’s issues by its catalog group and the scores it counts toward', async () => {
    const seed = await fixtures.crawl();
    const home = await page(seed, '/');
    await issue(seed, home, 'technical.indexable');
    await issue(seed, home, 'web.accessibility_form_names');

    const detail = await json(
      seed,
      `/site-crawls/${seed.crawlId}/pages/${home.id}`,
      pageDetailSchema,
    );
    expect(
      Object.fromEntries(
        detail.issues.map((row) => [row.rule_id, [row.group_id, row.score_roles]]),
      ),
    ).toEqual({
      'technical.indexable': [
        issueGroupId(seed.crawlId, 'technical.indexable'),
        ['aeo_readiness', 'web_fundamentals'],
      ],
      'web.accessibility_form_names': [
        issueGroupId(seed.crawlId, 'web.accessibility_form_names'),
        ['web_fundamentals'],
      ],
    });
    const catalog = await json(seed, `/site-crawls/${seed.crawlId}/issues`, siteIssuesPageSchema);
    expect(catalog.items.map((row) => row.group_id).toSorted()).toEqual(
      detail.issues.map((row) => row.group_id).toSorted(),
    );
  });

  it('bind a cursor to the filters and order it was issued for', async () => {
    const seed = await fixtures.crawl();
    await page(seed, '/');
    await page(seed, '/a');
    const first = await json(
      seed,
      `/site-crawls/${seed.crawlId}/pages?sort=inbound&limit=1`,
      pagesPageSchema,
    );
    expect(first.next_cursor).toBeTruthy();
    const replayed = await get(
      seed,
      `/site-crawls/${seed.crawlId}/pages?sort=url&limit=1&cursor=${first.next_cursor}`,
    );
    expect(replayed.status).toBe(400);
    expect(((await replayed.json()) as { error: { code: string } }).error.code).toBe(
      'invalid_cursor',
    );
  });

  it('show a full recrawl its frozen inventory, but never to a sample crawl', async () => {
    const seed = await fixtures.crawl();
    const earlier = await page(seed, '/earlier');
    const later = { ...seed, crawlId: randomUUID() };
    const [crawl] = await db
      .selectFrom('site_crawls')
      .selectAll()
      .where('id', '=', seed.crawlId)
      .execute();
    await db
      .insertInto('site_crawls')
      .values({
        ...crawl!,
        id: later.crawlId,
        created_at: new Date(Date.now() + 1000),
        configuration: JSON.stringify({ inventory_source_crawl_ids: [seed.crawlId] }),
      })
      .execute();
    const inherited = byUrl(
      (await json(seed, `/site-crawls/${later.crawlId}/pages`, pagesPageSchema)).items,
    );
    expect(inherited['/earlier']).toMatchObject({
      crawl_id: seed.crawlId,
      analysis_status: 'not_selected',
      issue_count: null,
    });
    expect((await get(seed, `/site-crawls/${later.crawlId}/pages/${earlier.id}`)).status).toBe(404);

    await db
      .updateTable('site_crawls')
      .set({ sample_mode: true })
      .where('id', '=', later.crawlId)
      .execute();
    expect(
      (await json(seed, `/site-crawls/${later.crawlId}/pages`, pagesPageSchema)).items,
    ).toEqual([]);
  });
});

describe('issue catalog', () => {
  it('reads the evaluations of the listed pages only, however many pages an issue affects', async () => {
    const seed = await fixtures.crawl();
    const rule = 'technical.indexable';
    for (const path of ['/a', '/b', '/c', '/d', '/e', '/f'])
      await issue(seed, await page(seed, path), rule); // NOSONAR
    const { recording, statements } = recordStatements(db);
    const detail = await issueDetail(recording, {
      workspaceId: seed.workspaceId,
      crawlId: seed.crawlId,
      groupId: issueGroupId(seed.crawlId, rule),
      paging: { limit: 1, cursor: null },
    });
    expect(detail).toMatchObject({ occurrence_count: 6, occurrences: [{ rule_id: rule }] });
    const listed = statements.find((statement) => statement.sql.includes('site_rule_evaluations'));
    const plan = await db.transaction().execute(async (trx) => {
      await sql`select set_config(name, 'off', true) from unnest(
        array['enable_hashjoin', 'enable_mergejoin', 'enable_seqscan', 'jit']) name`.execute(trx);
      const explain = `explain (analyze, format json) ${listed?.sql}`;
      return trx.executeQuery(CompiledQuery.raw(explain, [...(listed?.parameters ?? [])]));
    });
    const lookups = JSON.stringify(plan.rows).matchAll(
      /"Relation Name":"site_rule_evaluations(?:_\w+)?".*?"Actual Rows":(\d+),"Actual Loops":(\d+)/gu,
    );
    const read = [...lookups].map(([, rows, loops]) => Number(rows) * Number(loops));
    expect(read.reduce((total, rows) => total + rows, 0)).toBe(2);
  });

  it('binds occurrence cursors to the page filter and permits exhausted pages', async () => {
    const seed = await fixtures.crawl();
    const home = await page(seed, '/');
    const product = await page(seed, '/product');
    for (const target of [home, product]) await issue(seed, target, 'technical.indexable');
    const groupId = issueGroupId(seed.crawlId, 'technical.indexable');
    const detail = (paging: { limit: number; cursor: string | null }, scope = {}) =>
      issueDetail(db, {
        workspaceId: seed.workspaceId,
        crawlId: seed.crawlId,
        groupId,
        paging,
        ...scope,
      });
    const first = await detail({ limit: 1, cursor: null });
    expect(first.next_cursor).not.toBeNull();
    await expect(
      detail({ limit: 1, cursor: first.next_cursor! }, { siteUrlId: home.id }),
    ).rejects.toThrow('cursor');
    const cursor = encodeKeysetCursor(
      'issue_detail',
      {
        crawl_id: seed.crawlId,
        group_id: groupId,
        site_url_id: home.id,
        page_kind: null,
      },
      ['https://example.test/zzz', randomUUID()],
    );
    expect(await detail({ limit: 1, cursor }, { siteUrlId: home.id })).toMatchObject({
      occurrences: [],
      next_cursor: null,
    });
    await expect(detail({ limit: 1, cursor }, { siteUrlId: product.id })).rejects.toThrow('cursor');
    const products = await detail({ limit: 10, cursor: null }, { pageKind: 'product' });
    expect(products.occurrences.map((row) => row.site_url_id)).toEqual([product.id]);
    expect(products.affected_url_count).toBe(1);
    await expect(
      detail({ limit: 1, cursor: first.next_cursor! }, { pageKind: 'product' }),
    ).rejects.toThrow('cursor');
  });

  it('files a site-level finding only under the page kinds it was found on, counting their pages', async () => {
    const seed = await fixtures.crawl();
    const home = await page(seed, '/');
    const product = await page(seed, '/product');
    const other = await page(seed, '/product-2');
    const all = [product, other];
    await issue(seed, product, 'technical.indexable');
    await issue(seed, other, 'technical.title_present');
    await siteIssue(seed, home, all, 'technical.ai_crawler_access');
    await siteIssue(seed, home, all, 'technical.sitewide_broken_link', {
      count: 3,
      linking_page_kinds: ['homepage', 'product'],
      page_kind_counts: { homepage: 1, product: 2 },
    });
    await siteIssue(seed, home, all, 'technical.sitewide_link_redirect', {
      count: 1,
      linking_page_kinds: ['homepage'],
      page_kind_counts: { homepage: 1 },
    });
    const ofKind = (pageKind: string) =>
      json(seed, `/site-crawls/${seed.crawlId}/issues?page_kind=${pageKind}`, siteIssuesPageSchema);
    const affected = async (pageKind: string) =>
      Object.fromEntries(
        (await ofKind(pageKind)).items.map((row) => [row.rule_id, row.affected_url_count]),
      );

    expect(await affected('product')).toEqual({
      'technical.indexable': 1,
      'technical.title_present': 1,
      'technical.sitewide_broken_link': 2,
    });
    expect((await ofKind('product')).summary.affected_url_count).toBe(2);
    expect(await affected('homepage')).toEqual({
      'technical.ai_crawler_access': 1,
      'technical.sitewide_broken_link': 1,
      'technical.sitewide_link_redirect': 1,
    });
    const rail = await json(
      seed,
      `/site-crawls/${seed.crawlId}/issues/${issueGroupId(seed.crawlId, 'technical.sitewide_broken_link')}?page_kind=product`,
      siteIssueDetailSchema,
    );
    expect(rail.affected_url_count).toBe(2);
    const unfiltered = await json(
      seed,
      `/site-crawls/${seed.crawlId}/issues`,
      siteIssuesPageSchema,
    );
    expect(
      unfiltered.items.find((row) => row.rule_id === 'technical.sitewide_broken_link')
        ?.affected_url_count,
    ).toBe(3);
  });

  it('groups current issues by rule and counts groups, folding critical into high', async () => {
    const seed = await fixtures.crawl();
    const home = await page(seed, '/');
    const product = await page(seed, '/product');
    const stale = await page(seed, '/stale', { current: false });
    for (const target of [home, product]) await issue(seed, target, 'technical.indexable');
    await issue(seed, home, 'technical.title_present');
    await issue(seed, home, 'technical.canonical_integrity');
    for (const target of [home, product])
      await issue(seed, target, 'technical.meta_description_present');
    await issue(seed, stale, 'technical.https');

    const list = (query = '') =>
      json(seed, `/site-crawls/${seed.crawlId}/issues?${query}`, siteIssuesPageSchema);
    const rules = (page: { items: { rule_id: string }[] }) => page.items.map((g) => g.rule_id);
    const [indexable, title, canonical, meta] = ['indexable', 'title_present']
      .concat('canonical_integrity', 'meta_description_present')
      .map((rule) => `technical.${rule}`);
    const body = await list();
    expect(body.items.map((group) => [group.rule_id, group.severity, group.score_roles])).toEqual([
      [indexable, 'critical', ['aeo_readiness', 'web_fundamentals']],
      [title, 'high', ['web_fundamentals']],
      [meta, 'medium', ['web_fundamentals']],
      [canonical, 'medium', ['web_fundamentals']],
    ]);
    expect(body.items.map((group) => Object.hasOwn(group, 'finding_class'))).toEqual(
      Array(4).fill(false),
    );
    expect([body.items[0]!.group_id, body.items[0]!.affected_url_count]).toEqual([
      issueGroupId(seed.crawlId, indexable!),
      2,
    ]);
    expect(body.items[2]!.group_id).toBe(issueGroupId(seed.crawlId, meta!));
    expect(body.summary).toMatchObject({
      issue_count: 4,
      occurrence_count: 6,
      severity_counts: { critical: 0, high: 2, medium: 2 },
    });
    expect(Object.keys(body.summary)).not.toContain('advisory_issue_type_count');
    const medium = await list('severity=medium');
    expect(rules(medium)).toEqual([meta, canonical]);
    const refused = await get(seed, `/site-crawls/${seed.crawlId}/issues?finding_class=advisory`);
    expect([refused.status, await refused.json()]).toMatchObject([
      422,
      { error: { details: { errors: [{ loc: ['finding_class'], type: 'extra_forbidden' }] } } },
    ]);
    const byPages = await list('sort=pages&limit=2');
    const resumed = await list(`sort=pages&limit=2&cursor=${byPages.next_cursor}`);
    expect([rules(byPages), rules(resumed)]).toEqual([
      [indexable, meta],
      [title, canonical],
    ]);
    const high = await list('severity=high');
    expect(high.items).toHaveLength(2);
    expect(high.summary.severity_counts.high).toBe(2);

    const detail = await json(
      seed,
      `/site-crawls/${seed.crawlId}/issues/${body.items[0]!.group_id}`,
      siteIssueDetailSchema,
    );
    expect(detail).toMatchObject({ occurrence_count: 2, affected_url_count: 2 });
    expect(
      detail.occurrences.map((row: { site_url_id: string }) => row.site_url_id).sort(),
    ).toEqual([home.id, product.id].sort());
    expect((await get(seed, `/site-crawls/${seed.crawlId}/issues/${randomUUID()}`)).status).toBe(
      404,
    );

    const csv = await (
      await get(seed, `/site-crawls/${seed.crawlId}/export.csv?view=issues`)
    ).text();
    const [header, first, , third] = csv.split('\r\n');
    expect(header!.split(',')).toEqual([
      'title',
      'dimension',
      'category',
      'severity',
      'page_kind',
      'affected_url_count',
      'description',
      'remediation',
      'created_at',
    ]);
    expect(first).toContain('"homepage, product"');
    expect(third!.startsWith('Missing meta description,technical,metadata,medium,')).toBe(true);
    const filtered = await (
      await get(
        seed,
        `/site-crawls/${seed.crawlId}/export.csv?view=issues&severity=medium&sort=pages`,
      )
    ).text();
    expect(filtered.split('\r\n').map((line) => line.split(',')[0])).toEqual([
      'title',
      'Missing meta description',
      'Canonical URL conflict',
      '',
    ]);
    expect(
      (await get(seed, `/site-crawls/${seed.crawlId}/export.csv?view=pages&sort=severity`)).status,
    ).toBe(422);
  });

  it('reads each affected page’s value and exports one issue’s pages as CSV, in its workspace only', async () => {
    const seed = await fixtures.crawl();
    const rule = 'technical.meta_description_length';
    const short = { min_chars: 70, max_chars: 160, reason: 'too_short' };
    const home = await page(seed, '/');
    const shop = await page(seed, '/shop');
    await issue(seed, home, rule, { ...short, length: 10, meta_description: '  Short \n text ' });
    await issue(seed, shop, rule, { ...short, length: 4, meta_description: 'Tiny' });
    await issue(seed, home, 'technical.canonical_integrity');
    const groupId = issueGroupId(seed.crawlId, rule);
    const detail = await json(
      seed,
      `/site-crawls/${seed.crawlId}/issues/${groupId}`,
      siteIssueDetailSchema,
    );
    expect(detail.occurrences.map((row) => [row.normalized_url, row.value])).toEqual([
      ['https://example.test/', { kind: 'meta_description', text: 'Short text', length: 10 }],
      ['https://example.test/shop', { kind: 'meta_description', text: 'Tiny', length: 4 }],
    ]);
    const canonical = await json(
      seed,
      `/site-crawls/${seed.crawlId}/issues/${issueGroupId(seed.crawlId, 'technical.canonical_integrity')}`,
      siteIssueDetailSchema,
    );
    expect(canonical.occurrences.map((row) => row.value)).toEqual([{ kind: 'none' }]);

    const exportPath = `/site-crawls/${seed.crawlId}/export.csv?view=issue&group_id=${groupId}`;
    const lines = (await (await get(seed, exportPath)).text()).split('\r\n');
    expect(lines[0]).toBe(
      'normalized_url,page_kind,value,value_length,suggested_meta_description,evidence.max_chars,evidence.min_chars,evidence.reason,remediation',
    );
    expect(lines.slice(1).map((line) => line.split(',').slice(0, 8))).toEqual([
      ['https://example.test/', 'homepage', 'Short text', '10', '', '160', '70', 'too_short'],
      ['https://example.test/shop', 'product', 'Tiny', '4', '', '160', '70', 'too_short'],
      [''],
    ]);
    const outsider = await fixtures.crawl();
    await issue(outsider, await page(outsider, '/other'), rule, { ...short, length: 5 });
    expect((await get(outsider, exportPath)).status).toBe(404);
    expect((await get(seed, `${exportPath}&sort=pages`)).status).toBe(422);
    expect((await get(seed, `/site-crawls/${seed.crawlId}/export.csv?view=issue`)).status).toBe(
      422,
    );
  });

  it('serves an issue’s affected pages to an API key, inside the key’s project only', async () => {
    const seed = await fixtures.crawl();
    const home = await page(seed, '/');
    await issue(seed, home, 'technical.indexable');
    const groupId = issueGroupId(seed.crawlId, 'technical.indexable');
    const created = await app.request('/api/v1/api-keys', {
      method: 'POST',
      headers: {
        cookie: `${TEST_SESSION_COOKIE}=${await sessionToken({ sub: seed.userId, ver: 0 })}`,
        'x-workspace-id': seed.workspaceId,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ name: 'Issue export' }),
    });
    expect(created.status, await created.clone().text()).toBe(201);
    const { secret } = (await created.json()) as { secret: string };
    const read = (crawlId: string, group: string) =>
      app.request(`/v1/projects/${seed.projectId}/site-crawls/${crawlId}/issues/${group}`, {
        headers: { authorization: `Bearer ${secret}` },
      });

    const response = await read(seed.crawlId, groupId);
    expect(response.status, await response.clone().text()).toBe(200);
    const detail = siteIssueDetailSchema.parse(await response.json());
    expect(detail.occurrences.map((row) => row.site_url_id)).toEqual([home.id]);
    const outsider = await fixtures.crawl();
    expect((await read(outsider.crawlId, groupId)).status).toBe(404);
    expect((await read(seed.crawlId, randomUUID())).status).toBe(404);
  });

  it('serves the newest crawl’s issue page by project, named with that crawl', async () => {
    const seed = await fixtures.crawl();
    const home = await page(seed, '/');
    await issue(seed, home, 'technical.indexable');

    const latest = async (section: string) =>
      json(
        seed,
        `/projects/${seed.projectId}/site-health/issues?section=${section}`,
        latestCrawlIssuesPageSchema,
      );
    const body = await latest('technical');
    expect(body.crawl_id).toBe(seed.crawlId);
    expect(body.items.map((group) => group.rule_id)).toEqual(['technical.indexable']);
    expect((await latest('aeo')).items).toEqual([]);
  });

  it('ranks a severity tier by pages affected, pages it on that order, and searches titles', async () => {
    const seed = await fixtures.crawl();
    const home = await page(seed, '/');
    const product = await page(seed, '/product');
    await issue(seed, home, 'technical.https');
    for (const target of [home, product]) await issue(seed, target, 'web.mobile_viewport');

    const firstPage = await json(
      seed,
      `/site-crawls/${seed.crawlId}/issues?limit=1`,
      siteIssuesPageSchema,
    );
    expect(firstPage.items.map((group: { rule_id: string }) => group.rule_id)).toEqual([
      'web.mobile_viewport',
    ]);
    const secondPage = await json(
      seed,
      `/site-crawls/${seed.crawlId}/issues?limit=1&cursor=${encodeURIComponent(firstPage.next_cursor!)}`,
      siteIssuesPageSchema,
    );
    expect(secondPage.items.map((group: { rule_id: string }) => group.rule_id)).toEqual([
      'technical.https',
    ]);
    expect(secondPage.next_cursor).toBeNull();

    const searched = await json(
      seed,
      `/site-crawls/${seed.crawlId}/issues?query=${encodeURIComponent('VIEWPORT missing')}`,
      siteIssuesPageSchema,
    );
    expect(searched.items.map((group: { rule_id: string }) => group.rule_id)).toEqual([
      'web.mobile_viewport',
    ]);
  });

  it('lists each tab’s issues in the order asked for, counting every tab, and binds cursors to both', async () => {
    const seed = await fixtures.crawl();
    const home = await page(seed, '/');
    const product = await page(seed, '/product');
    await issue(seed, home, 'technical.https');
    for (const target of [home, product])
      await issue(seed, target, 'technical.canonical_integrity');
    await issue(seed, home, 'technical.title_present');
    await issue(seed, product, 'web.mobile_viewport');
    await issue(seed, home, 'aeo.schema_required_valid');
    const tab = async (query: string) => {
      const body = await json(
        seed,
        `/site-crawls/${seed.crawlId}/issues?${query}`,
        siteIssuesPageSchema,
      );
      return { rules: body.items.map((row) => row.rule_id), body };
    };

    const technical = await tab('section=technical');
    expect(technical.rules).toEqual(['technical.https', 'technical.canonical_integrity']);
    expect(technical.body.summary.section_counts).toEqual({ technical: 2, content: 2, aeo: 1 });
    expect((await tab('section=technical&sort=pages')).rules).toEqual([
      'technical.canonical_integrity',
      'technical.https',
    ]);
    expect((await tab('section=content')).rules.toSorted()).toEqual([
      'technical.title_present',
      'web.mobile_viewport',
    ]);
    expect((await tab('section=aeo')).rules).toEqual(['aeo.schema_required_valid']);
    const searched = await tab('section=aeo&query=viewport');
    expect(searched.rules).toEqual([]);
    expect(searched.body.summary.section_counts).toEqual({ technical: 0, content: 1, aeo: 0 });

    const first = await tab('section=technical&sort=pages&limit=1');
    const cursor = encodeURIComponent(first.body.next_cursor!);
    expect((await tab(`section=technical&sort=pages&limit=1&cursor=${cursor}`)).rules).toEqual([
      'technical.https',
    ]);
    for (const changed of ['section=technical&sort=severity', 'section=content&sort=pages']) {
      const replayed = await get(
        seed,
        `/site-crawls/${seed.crawlId}/issues?${changed}&limit=1&cursor=${cursor}`,
      );
      expect(replayed.status, changed).toBe(400);
    }
    expect((await get(seed, `/site-crawls/${seed.crawlId}/issues?section=seo`)).status).toBe(422);
    const outsider = await fixtures.crawl();
    expect(
      (await get(outsider, `/site-crawls/${seed.crawlId}/issues?section=technical`)).status,
    ).toBe(404);
  });

  it('serves the unfiltered list and summary its writers persisted; filters still read the issues', async () => {
    const seed = await fixtures.crawl();
    const home = await page(seed, '/');
    const product = await page(seed, '/product');
    const catalog = async () =>
      db
        .selectFrom('site_issue_catalogs')
        .select(['items', 'summary'])
        .where('crawl_id', '=', seed.crawlId)
        .execute();
    await issue(seed, home, 'technical.indexable', {}, false);
    expect(await catalog()).toEqual([]);
    await issue(seed, product, 'technical.indexable');
    expect(
      (await catalog()).map((row) => [
        z
          .array(z.object({ rule_id: z.string() }))
          .parse(row.items)
          .map((item) => item.rule_id),
        record(row.summary).affected_url_count,
      ]),
    ).toEqual([[['technical.indexable'], 2]]);
    const late = await issue(seed, home, 'technical.title_present', {}, false);
    await db
      .updateTable('site_issues')
      .set({ is_current: true })
      .where('evaluation_id', '=', late)
      .execute();
    const unfiltered = await json(
      seed,
      `/site-crawls/${seed.crawlId}/issues`,
      siteIssuesPageSchema,
    );
    expect(unfiltered.items.map((row) => [row.rule_id, row.affected_url_count])).toEqual([
      ['technical.indexable', 2],
    ]);
    expect(unfiltered.summary).toMatchObject({ issue_count: 1, affected_url_count: 2 });
    const high = await json(
      seed,
      `/site-crawls/${seed.crawlId}/issues?severity=high`,
      siteIssuesPageSchema,
    );
    expect(high.items.map((row) => row.rule_id)).toEqual([
      'technical.indexable',
      'technical.title_present',
    ]);
    await monitor(seed, product.id);
    const kept = await json(seed, `/site-crawls/${seed.crawlId}/issues`, siteIssuesPageSchema);
    const live = await json(
      seed,
      `/site-crawls/${seed.crawlId}/issues?severity=high`,
      siteIssuesPageSchema,
    );
    expect([
      kept.summary.monitored_affected_url_count,
      live.summary.monitored_affected_url_count,
    ]).toEqual([0, 1]);
    const outsider = await fixtures.crawl();
    expect((await get(outsider, `/site-crawls/${seed.crawlId}/issues`)).status).toBe(404);
  });
});

describe('dashboard', () => {
  it('shows a running site crawl, else the current crawl, never a page rerun or a later failure', async () => {
    const seed = await fixtures.crawl();
    const later = (offset: number, values: Parameters<SiteFixtures['sibling']>[1]) =>
      fixtures.sibling(seed, { ...values, created_at: new Date(Date.now() + offset) });
    const read = () =>
      json(seed, `/projects/${seed.projectId}/site-health`, siteHealthDashboardSchema);
    const shown = async () => (await read()).crawl?.id;

    await later(60_000, { configuration: JSON.stringify({ page_rerun: true }) });
    await later(120_000, { status: 'failed' });
    expect(await shown()).toBe(seed.crawlId);
    const running = await later(180_000, { status: 'running', completed_at: null });
    expect(await shown()).toBe(running);
  });

  it('names the last completed crawl beside a running one, and only then', async () => {
    const seed = await fixtures.crawl();
    const lastResult = async (query = '') =>
      (
        await json(
          seed,
          `/projects/${seed.projectId}/site-health${query}`,
          siteHealthDashboardSchema,
        )
      ).last_result;
    expect(await lastResult()).toBeNull();
    const running = await fixtures.sibling(seed, {
      status: 'running',
      completed_at: null,
      created_at: new Date(Date.now() + 60_000),
    });
    expect((await lastResult())?.crawl_id).toBe(seed.crawlId);
    expect(await lastResult(`?crawl_id=${running}`)).toBeNull();
  });

  it('reports a failed root fetch and resolves the quota without writing the runtime', async () => {
    const seed = await fixtures.crawl('failed');
    const task = await fixtures.task(seed, 'analyze');
    await db
      .updateTable('site_crawl_tasks')
      .set({
        status: 'failed',
        error_code: 'http_5xx',
        attempt_count: 3,
        url_hash: canonicalIdentity(seed.root).hash,
      })
      .where('id', '=', task)
      .execute();
    for (const attempt of [1, 2, 3])
      await fixtures.attempt(seed, task, {
        attempt_number: attempt,
        error_code: 'http_5xx',
        status_code: 503,
      });
    const runtime = () =>
      db
        .selectFrom('workspace_site_health_runtime')
        .selectAll()
        .where('workspace_id', '=', seed.workspaceId)
        .execute();
    const before = await runtime();

    const body = await json(
      seed,
      `/projects/${seed.projectId}/site-health`,
      siteHealthDashboardSchema,
    );
    expect(body.phase).toBe('terminal');
    expect(body.crawl?.failure_summary).toMatchObject({
      code: 'http_5xx',
      message: 'The site returned HTTP 503 after 3 attempts',
    });
    expect(body.root_errors).toHaveLength(3);
    expect(await runtime()).toEqual(before);
  });
});

describe('crawl events', () => {
  it('resume after an anchor, replay nothing for a foreign one, and redact totals', async () => {
    const seed = await fixtures.crawl();
    const ids: string[] = [];
    const events = z.array(siteCrawlEventSchema);
    for (const [index, type] of [
      'crawl.started',
      'discovery.progress',
      'crawl.completed',
    ].entries()) {
      const id = randomUUID();
      ids.push(id);
      await db
        .insertInto('site_crawl_events')
        .values({
          id,
          workspace_id: seed.workspaceId,
          crawl_id: seed.crawlId,
          event_type: type,
          message: '',
          payload: JSON.stringify({ analyzed: index, total: 50 }),
          created_at: new Date(Date.now() + index),
        })
        .execute();
    }
    const after = await json(
      seed,
      `/site-crawls/${seed.crawlId}/events?last_event_id=${ids[0]}`,
      events,
    );
    expect(after.map((event) => event.id)).toEqual(ids.slice(1));
    expect(
      await json(seed, `/site-crawls/${seed.crawlId}/events?last_event_id=${randomUUID()}`, events),
    ).toEqual([]);
    const replayRefused = await get(seed, `/site-crawls/${seed.crawlId}/events?last_event_id=bad`);
    expect(replayRefused.status).toBe(422);
    const streamRefused = await get(seed, `/site-crawls/${seed.crawlId}/events?stream=true`, {
      'last-event-id': 'bad',
    });
    expect(streamRefused.status).toBe(422);
    const replay = await json(seed, `/site-crawls/${seed.crawlId}/events`, events);
    expect(replay[1]!.payload).toEqual({ analyzed: 1 });

    process.env.SITE_HEALTH_SSE_POLL_INTERVAL_SECONDS = '0.01';
    const stream = await get(seed, `/site-crawls/${seed.crawlId}/events?stream=true`);
    expect(stream.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    const text = await stream.text();
    expect(text.match(/^event: /gmu)).toHaveLength(3);
    expect(text).toContain(`id: ${ids[2]}`);
    const statuses: number[] = [];
    for (let index = 0; index < 4; index++) {
      const next = await get(seed, `/site-crawls/${seed.crawlId}/events?stream=true`);
      statuses.push(next.status);
      await next.text(); // NOSONAR
    }
    expect(statuses).toEqual([200, 200, 200, 200]);
  });
});

describe('conditional snapshot reads', () => {
  it('compress and tag a snapshot read, answering a matching If-None-Match with 304', async () => {
    const seed = await fixtures.crawl();
    const snapshot = await fixtures.snapshot(seed, 'complete');
    await db
      .updateTable('site_health_snapshots')
      .set({
        aeo_measurement_state: 'not_measured',
        web_fundamentals_state: 'measured',
        classification_state: 'complete',
        search_eligibility: 'eligible',
      })
      .where('id', '=', snapshot)
      .execute();
    const path = `/projects/${seed.projectId}/site-health/overview`;

    const first = await get(seed, path, { 'accept-encoding': 'gzip' });
    expect(first.status).toBe(200);
    expect(first.headers.get('content-encoding')).toBe('gzip');
    expect(first.headers.get('cache-control')).toBe('private, no-cache');
    const tag = first.headers.get('etag')!;
    expect(tag).toMatch(/^W\/"[\w-]{43}"$/);
    const unzipped = new Response(first.body!.pipeThrough(new DecompressionStream('gzip')));
    expect(siteHealthOverviewSchema.parse(await unzipped.json()).snapshot_id).toBe(snapshot);

    const unchanged = await get(seed, path, { 'if-none-match': tag });
    expect([unchanged.status, await unchanged.text()]).toEqual([304, '']);
    expect(unchanged.headers.get('etag')).toBe(tag);
    expect(unchanged.headers.get('cache-control')).toBe('private, no-cache');

    await db
      .updateTable('site_health_snapshots')
      .set({ web_fundamentals_score: 12 })
      .where('id', '=', snapshot)
      .execute();
    const changed = await get(seed, path, { 'if-none-match': tag });
    expect(changed.status).toBe(200);
    expect(changed.headers.get('etag')).toMatch(/^W\/"[\w-]{43}"$/);
    expect(changed.headers.get('etag')).not.toBe(tag);
    expect(siteHealthOverviewSchema.parse(await changed.json()).web_fundamentals_score).toBe(12);
  });

  it("tag a terminal crawl's issues, never a running crawl's", async () => {
    const terminal = await fixtures.crawl();
    const running = await fixtures.crawl('running');
    const settled = await get(terminal, `/site-crawls/${terminal.crawlId}/issues`);
    expect(settled.status).toBe(200);
    expect(settled.headers.get('etag')).toMatch(/^W\/"[\w-]{43}"$/);
    const growing = await get(running, `/site-crawls/${running.crawlId}/issues`);
    expect(growing.status).toBe(200);
    expect(growing.headers.get('etag')).toBeNull();
    expect(growing.headers.get('cache-control')).toBe('private, no-store, max-age=0');
    const latest = (seed: SiteSeed) => get(seed, `/projects/${seed.projectId}/site-health/issues`);
    expect((await latest(terminal)).headers.get('etag')).toMatch(/^W\/"[\w-]{43}"$/);
    expect((await latest(running)).status).toBe(404);
  });
});

describe('snapshot projections', () => {
  it('read the earlier site crawl after a page rerun on every surface, unless the rerun is named', async () => {
    const seed = await fixtures.crawl();
    const site = await fixtures.snapshot(seed, 'complete');
    const rerun = {
      ...seed,
      crawlId: await fixtures.sibling(seed, {
        configuration: JSON.stringify({ page_rerun: true }),
        created_at: new Date(Date.now() + 60_000),
      }),
    };
    const rerunSnapshot = await fixtures.snapshot(rerun, 'partial');
    await db
      .updateTable('site_health_snapshots')
      .set({
        aeo_measurement_state: 'not_measured',
        web_fundamentals_state: 'measured',
        classification_state: 'complete',
        search_eligibility: 'eligible',
      })
      .where('id', 'in', [site, rerunSnapshot])
      .execute();
    const path = `/projects/${seed.projectId}/site-health/overview`;
    const read = async (query: string) =>
      (await json(seed, `${path}${query}`, siteHealthOverviewSchema)).snapshot_id;
    expect(await read('')).toBe(site);
    expect(await read(`?crawl_id=${rerun.crawlId}`)).toBe(rerunSnapshot);

    const scope = { workspaceId: seed.workspaceId, projectId: seed.projectId };
    const mcp = { db, scope, origin: '' };
    expect((await resolveCrawl(db, scope))?.id).toBe(seed.crawlId);
    expect(await siteSnapshot(mcp, {})).toMatchObject({
      snapshot_id: site,
      crawl_id: seed.crawlId,
    });
    expect(await siteSnapshot(mcp, { snapshot_id: rerun.crawlId })).toMatchObject({
      snapshot_id: rerunSnapshot,
    });
    expect(await crawlability(mcp, {})).toMatchObject({ crawl_id: seed.crawlId });
    expect(await latestLinkCrawl(db, scope)).toEqual({ id: seed.crawlId });
  });

  it('fill presentation fields an older frozen snapshot lacks, and never recompute it', async () => {
    const seed = await fixtures.crawl();
    expect((await get(seed, `/projects/${seed.projectId}/site-health/overview`)).status).toBe(404);
    const snapshot = await fixtures.snapshot(seed, 'complete');
    await db
      .updateTable('site_health_snapshots')
      .set({
        aeo_measurement_state: 'limited_evidence',
        web_fundamentals_state: 'measured',
        classification_state: 'complete',
        search_eligibility: 'eligible',
        readiness_dimensions: JSON.stringify([
          {
            key: 'machine-readability',
            score: null,
            reason: 'unresolved_checks',
            coverage: 0,
            earned_points: 0,
            expected_points: 1,
            determinate_points: 0,
            dimension_applicability: 'applicable',
            determinate_checkpoint_ids: [],
            dimension_measurement_state: 'not_measured',
          },
          { key: 'retired-pillar' },
        ]),
        top_issues: JSON.stringify([
          {
            rule_id: 'technical.indexable',
            severity: 'critical',
            category: 'indexing',
            description: '',
            remediation: '',
            affected_pages: 1,
            eligibility_blocker: true,
          },
          {
            rule_id: 'technical.title_present',
            severity: 'high',
            category: 'metadata',
            description: '',
            remediation: '',
            affected_pages: 1,
            eligibility_blocker: false,
          },
          {
            rule_id: 'fixture.retired_rule',
            severity: 'low',
            category: 'technical',
            description: '',
            remediation: '',
            affected_pages: 1,
            eligibility_blocker: false,
          },
        ]),
        aeo_readiness_diagnostic: JSON.stringify({
          state: 'limited_evidence',
          crawl_id: seed.crawlId,
          score: 40,
          coverage: 0.5,
          profile_version: 'p',
          schema_contract_version: 's',
          scoring_version: 'v',
          presentation_version: 'r',
          analyzer_version: 'a',
          source_analysis_ids: [],
          analysis_count: 1,
          affected_page_count: 1,
          dimensions: [],
          limitations: [],
        }),
      })
      .where('id', '=', snapshot)
      .execute();

    const overview = await json(
      seed,
      `/projects/${seed.projectId}/site-health/overview`,
      siteHealthOverviewSchema,
    );
    expect(overview.aeo_dimensions).toHaveLength(1);
    expect(overview.aeo_dimensions[0]).toMatchObject({
      label: 'Machine readability',
      unresolved_count: 0,
    });
    expect(overview.top_issues[0]).toMatchObject({
      title: 'Page blocked from indexing',
      impact_band: 4,
      impact_label: 'Critical',
    });
    expect(
      Object.fromEntries(overview.top_issues.map((row) => [row.rule_id, row.section])),
    ).toEqual({
      'technical.indexable': 'technical',
      'technical.title_present': 'content',
      'fixture.retired_rule': null,
    });
    expect(overview.open_issue_trend).toEqual([]);

    const readiness = await json(
      seed,
      `/projects/${seed.projectId}/site-health/aeo-readiness`,
      aeoReadinessSchema,
    );
    expect(readiness).toMatchObject({ state: 'limited_evidence', score: 40 });
  });

  it("plot the project's persisted open issues per day, oldest first", async () => {
    const seed = await fixtures.crawl();
    await db
      .updateTable('site_health_snapshots')
      .set({
        aeo_measurement_state: 'not_measured',
        web_fundamentals_state: 'not_measured',
        classification_state: 'not_measured',
      })
      .where('id', '=', await fixtures.snapshot(seed, 'complete'))
      .execute();
    const other = await fixtures.crawl();
    const point = (owner: SiteSeed, day: string, openCount: number) => ({
      id: randomUUID(),
      workspace_id: owner.workspaceId,
      project_id: owner.projectId,
      day,
      open_count: openCount,
      source_crawl_id: owner.crawlId,
      policy_version: '1',
      created_at: new Date(),
      updated_at: new Date(),
    });
    await db
      .insertInto('site_issue_trend')
      .values([
        point(seed, '2026-11-03', 9),
        point(seed, '2026-11-01', 12),
        point(other, '2026-11-02', 40),
      ])
      .execute();

    const overview = await json(
      seed,
      `/projects/${seed.projectId}/site-health/overview`,
      siteHealthOverviewSchema,
    );
    expect(overview.open_issue_trend).toEqual([
      { day: '2026-11-01', open_count: 12 },
      { day: '2026-11-03', open_count: 9 },
    ]);
  });

  it('render the snapshot without its provenance id lists, which stay persisted', async () => {
    const seed = await fixtures.crawl();
    const snapshot = await fixtures.snapshot(seed, 'complete');
    const ids = [randomUUID(), randomUUID()];
    const finding = { rule_id: 'web.mobile_viewport', title: 'Viewport', remediation: 'Add one' };
    const field = { state: 'unavailable', reason: 'provider_not_configured' };
    await db
      .updateTable('site_health_snapshots')
      .set({
        aeo_measurement_state: 'measured',
        web_fundamentals_state: 'measured',
        classification_state: 'complete',
        search_eligibility: 'eligible',
        classification_source_analysis_ids: ids,
        classification_source_artifact_ids: ids,
        classification_source_task_ids: ids,
        web_fundamentals: JSON.stringify({
          state: 'measured',
          areas: [
            {
              key: 'mobile',
              state: 'measured',
              coverage: 1,
              passed_count: 1,
              missing_count: 1,
              unknown_count: 0,
              unavailable_count: 0,
              unavailable_checks: [],
              top_findings: [{ ...finding, affected_pages: 1, source_evaluation_ids: ids }],
            },
          ],
          field_data: { ...field, lcp: null, inp: null, cls: null },
          source_analysis_ids: ids,
          source_artifact_ids: ids,
          source_evaluation_ids: ids,
          limitations: [],
        }),
        aeo_readiness_diagnostic: JSON.stringify({
          state: 'measured',
          crawl_id: seed.crawlId,
          score: 80,
          coverage: 1,
          profile_version: 'p',
          schema_contract_version: 's',
          scoring_version: 'v',
          presentation_version: 'r',
          analyzer_version: 'a',
          source_analysis_ids: ids,
          analysis_count: 2,
          affected_page_count: 0,
          dimensions: [],
          limitations: [],
        }),
      })
      .where('id', '=', snapshot)
      .execute();

    const response = await get(seed, `/projects/${seed.projectId}/site-health/overview`);
    expect(response.status, await response.clone().text()).toBe(200);
    const body = z.record(z.string(), z.unknown());
    const overview = body.parse(await response.json());
    expect(overview.web_fundamentals).toEqual({
      state: 'measured',
      areas: [
        {
          key: 'mobile',
          state: 'measured',
          coverage: 1,
          passed_count: 1,
          missing_count: 1,
          unknown_count: 0,
          unavailable_count: 0,
          unavailable_checks: [],
          top_findings: [{ ...finding, affected_pages: 1 }],
        },
      ],
      field_data: { ...field, lcp: null, inp: null, cls: null },
      limitations: [],
    });
    expect(Object.keys(overview).filter((key) => key.includes('_ids'))).toEqual([]);
    const readiness = body.parse(
      await (await get(seed, `/projects/${seed.projectId}/site-health/aeo-readiness`)).json(),
    );
    expect(readiness).toMatchObject({ state: 'measured', score: 80, analysis_count: 2 });
    expect('source_analysis_ids' in readiness).toBe(false);
    const stored = await db
      .selectFrom('site_health_snapshots')
      .select(['classification_source_task_ids', 'web_fundamentals'])
      .where('id', '=', snapshot)
      .executeTakeFirstOrThrow();
    expect(stored).toMatchObject({
      classification_source_task_ids: ids,
      web_fundamentals: { source_evaluation_ids: ids },
    });
  });

  it('require both crawls of an exact change pair', async () => {
    const seed = await fixtures.crawl();
    const response = await get(
      seed,
      `/projects/${seed.projectId}/site-health/changes/summary?crawl_a_id=${seed.crawlId}`,
    );
    expect(response.status).toBe(422);
    const summary = await json(
      seed,
      `/projects/${seed.projectId}/site-health/changes/summary`,
      changeSummarySchema,
    );
    expect(summary).toMatchObject({ state: 'unavailable', snapshot_id: null });
  });

  it('reads no orphans in an architecture whose pages form a parent cycle', async () => {
    const seed = await fixtures.crawl();
    const snapshot = await fixtures.snapshot(seed, 'complete');
    const node = (id: string, url: string, parent: string | null) => ({
      site_url_id: id,
      url,
      title: '',
      page_kind: 'product',
      parent_site_url_id: parent,
      parent_source: 'url_parent',
    });
    const [a, b, root] = [randomUUID(), randomUUID(), randomUUID()];
    await db
      .insertInto('site_observed_architectures')
      .values({
        id: randomUUID(),
        workspace_id: seed.workspaceId,
        project_id: seed.projectId,
        crawl_id: seed.crawlId,
        source_snapshot_id: snapshot,
        coverage_state: 'complete',
        page_count: 3,
        hierarchy: JSON.stringify([
          node(root, 'https://example.test/', null),
          node(a, 'https://example.test/a', b),
          node(b, 'https://example.test/b', a),
        ]),
        internal_linking: JSON.stringify({
          internal_link_count: 2,
          content_link_count: 1,
          pages_with_incoming_count: 3,
          pages_with_incoming_percentage: 100,
        }),
        page_kinds: '[]',
        architecture_formula_version: 'fixture',
        archetype_policy_version: 'fixture',
        analyzer_version: 'fixture',
        extractor_version: 'fixture',
        rule_version: 'fixture',
        created_at: new Date(),
      })
      .execute();

    const model = await json(
      seed,
      `/projects/${seed.projectId}/site-health/architecture`,
      architectureSchema,
    );
    expect(model.internal_linking.orphan_page_count).toBe(0);
  });
});

describe('issue history', () => {
  it('lists only resolved issues, never the page’s current ones', async () => {
    const seed = await fixtures.crawl();
    const home = await page(seed, '/');
    const earlier = await fixtures.page(seed, '/', {}, { current: false, siteUrlId: home.id });
    await issue(seed, earlier, 'technical.indexable');
    await issue(seed, earlier, 'technical.title_present');
    await issue(seed, home, 'technical.indexable');

    const path = `/site-crawls/${seed.crawlId}/pages/${home.id}/issue-history`;
    const history = await json(seed, path, issueHistoryPageSchema);
    expect(history.current_analysis_finalized).toBe(true);
    expect(history.items.map((row: { rule_id: string }) => row.rule_id)).toEqual([
      'technical.title_present',
    ]);
    const pending = await fixtures.page(seed, '/pending', {});
    await observe(seed, pending.id);
    expect(
      await json(
        seed,
        `/site-crawls/${seed.crawlId}/pages/${pending.id}/issue-history`,
        issueHistoryPageSchema,
      ),
    ).toEqual({ items: [], next_cursor: null, current_analysis_finalized: false });
    expect((await get(await fixtures.crawl(), path)).status).toBe(404);
  });

  it('keeps the homepage’s still-open site-level findings out of its resolved history', async () => {
    const seed = await fixtures.crawl();
    const home = await page(seed, '/');
    const earlier = await fixtures.page(seed, '/', {}, { current: false, siteUrlId: home.id });
    await issue(seed, earlier, 'technical.title_present');
    await architectureIssue(seed, home, 'architecture.orphan_pages');

    const history = await json(
      seed,
      `/site-crawls/${seed.crawlId}/pages/${home.id}/issue-history`,
      issueHistoryPageSchema,
    );
    expect(history.items.map((row: { rule_id: string }) => row.rule_id)).toEqual([
      'technical.title_present',
    ]);
  });
});

describe('content handoff', () => {
  it('hands a too-short meta description to content generation with its current text', async () => {
    const seed = await fixtures.crawl();
    const target = await page(seed, '/short-meta');
    const evaluationId = await fixtures.evaluation(
      seed,
      target,
      'technical.meta_description_length',
      'missing',
    );
    await db
      .updateTable('site_rule_evaluations')
      .set({
        evidence: JSON.stringify({ reason: 'too_short', length: 6, meta_description: 'Short.' }),
      })
      .where('id', '=', evaluationId)
      .execute();
    const ref = {
      project_id: seed.projectId,
      crawl_id: seed.crawlId,
      site_url_id: target.id,
      source_analysis_id: target.analysisId,
      dimension: 'metadata',
      checkpoint_ids: ['technical.meta_description_length', 'technical.h1_present'],
    };
    const handoff = await contentHandoff(
      db,
      { workspaceId: seed.workspaceId, projectId: seed.projectId },
      ref,
    );
    expect([handoff.checkpoint_ids, handoff.target_fields, handoff.captured_values]).toEqual([
      ['technical.meta_description_length'],
      ['meta_description'],
      ['Short.'],
    ]);
  });
});

describe('workspace authorization', () => {
  it('answers 404 for another workspace’s crawl and project', async () => {
    const seed = await fixtures.crawl();
    const foreign = await fixtures.crawl();
    for (const path of [
      `/site-crawls/${seed.crawlId}`,
      `/site-crawls/${seed.crawlId}/pages`,
      `/site-crawls/${seed.crawlId}/issues`,
      `/site-crawls/${seed.crawlId}/issues?section=aeo&sort=pages`,
      `/site-crawls/${seed.crawlId}/events`,
      `/site-crawls/${seed.crawlId}/export.csv?view=pages`,
    ])
      expect((await get(foreign, path)).status, path).toBe(404);
    const refusals = [];
    for (const suffix of [
      '',
      '/pages',
      '/issues',
      '/overview',
      '/aeo-readiness',
      '/architecture',
      '/changes',
      '/changes/summary',
      '/robots-history',
    ]) {
      const response = await get(foreign, `/projects/${seed.projectId}/site-health${suffix}`);
      const body = (await response.json()) as { error: { message: string } };
      refusals.push([suffix, response.status, body.error.message]);
    }
    expect(refusals).toEqual(
      [
        '',
        '/pages',
        '/issues',
        '/overview',
        '/aeo-readiness',
        '/architecture',
        '/changes',
        '/changes/summary',
        '/robots-history',
      ].map((suffix) => [suffix, 404, 'Project not found']),
    );
  });
});
