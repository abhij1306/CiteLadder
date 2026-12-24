import { randomUUID } from 'node:crypto';
import { pagesPageSchema } from '@citeladder/contracts/site-health';
import { sql } from 'kysely';
import { afterAll, expect, it, vi } from 'vitest';

import { createApp } from '../src/app.ts';
import { policy } from '../src/config.ts';
import { refreshIssueCurrency } from '../src/site-health/issue-currency.ts';
import { loadCrawl } from '../src/site-health/reads/crawl.ts';
import { tableExport } from '../src/site-health/reads/exports.ts';
import { InventoryReads, inventoryReads } from '../src/site-health/reads/inventory-reads.ts';
import { sessionToken, TEST_SESSION_COOKIE, testConfig, testDatabase } from './support.ts';
import { SiteFixtures, type SiteSeed } from './site-health-fixtures.ts';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });
const config = testConfig();
const db = testDatabase(config);
const app = createApp(config, db);
const fixtures = new SiteFixtures(db);

afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

type Page = Awaited<ReturnType<SiteFixtures['page']>>;
type Measures = { indexable: boolean; web: number; aeo: number | null };

async function get(seed: SiteSeed, path: string) {
  return app.request(`/api/v1${path}`, {
    headers: {
      cookie: `${TEST_SESSION_COOKIE}=${await sessionToken({ sub: seed.userId, ver: 0 })}`,
      'x-workspace-id': seed.workspaceId,
    },
  });
}

async function list(seed: SiteSeed, query: string) {
  const response = await get(seed, `/site-crawls/${seed.crawlId}/pages?${query}`);
  expect(response.status, await response.clone().text()).toBe(200);
  return pagesPageSchema.parse(await response.json());
}

async function measuredPage(seed: SiteSeed, path: string, measures: Measures) {
  const page = await fixtures.page(seed, path, {}, { observed: true });
  const { extractor_version } = await loadCrawl(db, seed.workspaceId, seed.crawlId);
  await db
    .updateTable('site_page_analyses')
    .set({
      finalized_at: new Date(),
      source_evaluation_ids: [],
      web_fundamentals_state: 'measured',
      aeo_measurement_state: 'not_measured',
      main_content_indexable: measures.indexable,
      web_fundamentals_score: measures.web,
      aeo_readiness_score: measures.aeo,
    })
    .where('id', '=', page.analysisId)
    .execute();
  await db
    .insertInto('site_page_link_metrics')
    .values({
      id: randomUUID(),
      workspace_id: seed.workspaceId,
      project_id: seed.projectId,
      crawl_id: seed.crawlId,
      site_url_id: page.id,
      inbound_count: 1,
      outbound_count: 0,
      main_content_inbound_count: 0,
      main_content_outbound_count: 0,
      nofollow_inbound_count: 0,
      source_page_count: 1,
      authority_share: 0,
      authority_rank: 1,
      extractor_version,
      formula_version: policy.site_health.link_metrics.formula_version,
      created_at: new Date(),
    })
    .execute();
  return page;
}

async function currentIssue(seed: SiteSeed, page: Page, ruleId: string) {
  const { source_evaluation_ids: named } = await db
    .selectFrom('site_page_analyses')
    .select('source_evaluation_ids')
    .where('id', '=', page.analysisId)
    .executeTakeFirstOrThrow();
  const evaluationId = await fixtures.evaluation(seed, page, ruleId, 'missing');
  await fixtures.issue(seed, page, ruleId, evaluationId);
  await db
    .updateTable('site_page_analyses')
    .set({
      source_evaluation_ids: sql<string[]>`${named ?? []}::uuid[] || ${[evaluationId]}::uuid[]`,
    })
    .where('id', '=', page.analysisId)
    .execute();
  await refreshIssueCurrency(db, await loadCrawl(db, seed.workspaceId, seed.crawlId));
}

it('filter pages by current issue, indexability and score in the list, its cursor and its export', async () => {
  const seed = await fixtures.crawl();
  const outsider = await fixtures.crawl();
  const home = await measuredPage(seed, '/', { indexable: true, web: 90, aeo: 49.4 });
  const deep = await measuredPage(seed, '/a/b/c', {
    indexable: false,
    web: 40,
    aeo: null,
  });
  await measuredPage(seed, '/clean', { indexable: true, web: 79.4, aeo: 80 });
  const stranger = await measuredPage(outsider, '/', { indexable: true, web: 0, aeo: 0 });
  await currentIssue(seed, home, 'technical.indexable');
  await currentIssue(seed, deep, 'technical.indexable');
  await currentIssue(seed, deep, 'web.accessibility_form_names');
  await currentIssue(outsider, stranger, 'technical.indexable');

  const paths = async (query: string) =>
    (await list(seed, `sort=url&${query}`)).items.map(
      (item) => new URL(item.normalized_url).pathname,
    );
  expect(await paths('rule=technical.indexable')).toEqual(['/', '/a/b/c']);
  expect(await paths('rule=web.accessibility_form_names')).toEqual(['/a/b/c']);
  expect(await paths('with_issues=true')).toEqual(['/', '/a/b/c']);
  expect(await paths('indexable=false')).toEqual(['/a/b/c']);
  expect(await paths('indexable=true')).toEqual(['/', '/clean']);
  expect(await paths('score_role=web_fundamentals&max_score=79')).toEqual(['/a/b/c', '/clean']);
  expect(await paths('score_role=aeo_readiness&max_score=49')).toEqual(['/']);
  expect((await get(seed, `/site-crawls/${seed.crawlId}/pages?max_score=49`)).status).toBe(422);
  expect(
    (await list(outsider, 'rule=technical.indexable')).items.map((item) => item.site_url_id),
  ).toEqual([stranger.id]);

  const first = await list(seed, 'rule=technical.indexable&sort=url&limit=1');
  const resume = (query: string) =>
    get(
      seed,
      `/site-crawls/${seed.crawlId}/pages?sort=url&limit=1&cursor=${first.next_cursor}&${query}`,
    );
  const next = await resume('rule=technical.indexable');
  expect(next.status).toBe(200);
  expect(pagesPageSchema.parse(await next.json()).items.map((item) => item.site_url_id)).toEqual([
    deep.id,
  ]);
  for (const other of [
    'rule=web.accessibility_form_names',
    'rule=technical.indexable&with_issues=true',
    'rule=technical.indexable&indexable=true',
    'rule=technical.indexable&score_role=web_fundamentals&max_score=100',
  ])
    expect((await resume(other)).status, other).toBe(400);

  const filters = 'rule=technical.indexable&indexable=true';
  const csv = await (
    await get(seed, `/site-crawls/${seed.crawlId}/export.csv?view=pages&${filters}`)
  ).text();
  const exported = csv
    .trim()
    .split(/\r?\n/u)
    .slice(1)
    .map((line) => line.split(',')[0]);
  const listed = (await list(seed, filters)).items;
  expect(listed.map((item) => item.site_url_id)).toEqual([home.id]);
  expect(exported).toEqual(listed.map((item) => item.normalized_url));
});

it('pages the default order through analysed pages, then every other page, without a whole-inventory read', async () => {
  const seed = await fixtures.crawl();
  for (const path of ['/d', '/b', '/f'])
    await measuredPage(seed, path, { indexable: true, web: 90, aeo: null }); // NOSONAR
  for (const path of ['/e', '/a', '/c'])
    await fixtures.page(seed, path, {}, { observed: true, current: false }); // NOSONAR
  await fixtures.page(seed, '/unseen', {}, { current: false });
  const whole = vi.spyOn(inventoryReads, 'run');
  try {
    for (const analyzed_url_count of [0, 1000]) {
      await db // NOSONAR
        .updateTable('site_crawls')
        .set({ analyzed_url_count })
        .where('id', '=', seed.crawlId)
        .execute();
      for (const limit of [1, 2, 3, 4, 50]) {
        const paths: string[] = [];
        let cursor = '';
        do {
          const read = await list(seed, `limit=${limit}${cursor}`); // NOSONAR
          paths.push(...read.items.map((item) => new URL(item.normalized_url).pathname));
          cursor = read.next_cursor ? `&cursor=${read.next_cursor}` : '';
        } while (cursor);
        expect(paths, `limit ${limit}`).toEqual(['/b', '/d', '/f', '/a', '/c', '/e']);
      }
    }
    expect(whole).not.toHaveBeenCalled();
    await list(seed, 'sort=inbound');
    expect(whole).toHaveBeenCalledTimes(1);
    expect((await list(seed, 'query=/d&sort=url')).items).toHaveLength(1);
    expect(whole).toHaveBeenCalledTimes(2);
  } finally {
    whole.mockRestore();
  }
});

it('exports pages in batches, and says when the row limit cut the list', async () => {
  const seed = await fixtures.crawl();
  for (const path of ['/a', '/b', '/c', '/d', '/e'])
    await measuredPage(seed, path, { indexable: true, web: 90, aeo: null }); // NOSONAR
  const download = async () => {
    const { body, truncated } = await tableExport(db, {
      workspaceId: seed.workspaceId,
      crawlId: seed.crawlId,
      view: 'pages',
      filters: {},
      sort: 'status',
    });
    const chunks: string[] = [];
    const text = new Response(body).body!.pipeThrough(new TextDecoderStream());
    for await (const chunk of text) chunks.push(chunk);
    return { rows: chunks.join('').trim().split(/\r?\n/u).length - 1, truncated };
  };
  const settings = policy.site_health.reads;
  const size = settings.pages_export_page_size;
  settings.pages_export_page_size = 2;
  try {
    vi.stubEnv('SITE_HEALTH_MAX_EXPORT_ITEMS', '5');
    expect(await download()).toEqual({ rows: 5, truncated: false });
    vi.stubEnv('SITE_HEALTH_MAX_EXPORT_ITEMS', '4');
    expect(await download()).toEqual({ rows: 4, truncated: true });
    settings.pages_export_page_size = 10;
    expect(await download()).toEqual({ rows: 4, truncated: true });
  } finally {
    settings.pages_export_page_size = size;
    vi.unstubAllEnvs();
  }
});

it('runs whole-inventory reads a few at a time, one workspace never taking every place', async () => {
  const reads = new InventoryReads({ total: 3, per_workspace: 2, waiting_per_workspace: 1 });
  const started: string[] = [];
  const finish = new Map<string, () => void>();
  const read = (workspace: string, name: string) =>
    reads.run(workspace, () => {
      started.push(name);
      return new Promise<void>((resolve) => {
        finish.set(name, resolve);
      });
    });
  const first = read('a', 'a1');
  const rest = [read('a', 'a2'), read('a', 'a3'), read('b', 'b1')];
  await expect(read('a', 'a4')).rejects.toMatchObject({ status: 429 });
  expect(started).toEqual(['a1', 'a2', 'b1']);
  finish.get('a1')!();
  await first;
  await vi.waitFor(() => expect(started).toEqual(['a1', 'a2', 'b1', 'a3']));
  for (const name of ['a2', 'a3', 'b1']) finish.get(name)!();
  await Promise.all(rest);
});

it('gives up the wait for a place when the caller stops', async () => {
  const reads = new InventoryReads({ total: 1, per_workspace: 1 });
  const held = Promise.withResolvers<void>();
  const first = reads.run('a', () => held.promise);
  const stop = new AbortController();
  const stopped = reads.run('a', async () => 'read', stop.signal);
  const next = reads.run('a', async () => 'read');
  stop.abort(new Error('lease lost'));
  await expect(stopped).rejects.toThrow('lease lost');
  held.resolve();
  await first;
  expect(await next).toBe('read');
});
