import { randomUUID } from 'node:crypto';
import { sql, type Insertable } from 'kysely';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { SiteCrawls } from '../src/generated/db-schema.ts';
import { policy } from '../src/config.ts';
import { record } from '../src/db/json.ts';
import { analyzePage } from '../src/site-health/analysis/analyze-page.ts';
import { extractPageFacts } from '../src/site-health/analysis/facts.ts';
import { pageAnalysisInput, writePageAnalysis } from '../src/site-health/analysis-rows.ts';
import { prepareFinalization } from '../src/site-health/lifecycle-finalize.ts';
import { appendFinalRevisions } from '../src/site-health/terminal-analysis.ts';
import { issues } from '../src/site-health/reads/issues.ts';
import { loadCrawl } from '../src/site-health/reads/crawl.ts';
import { persistPageFacts } from '../src/site-health/issue-catalog.ts';
import { pages } from '../src/site-health/reads/pages.ts';
import { addArchitectureIssues, persistCrawlSnapshot } from '../src/site-health/snapshot.ts';
import {
  publishCancelledCrawls,
  reconcileAfterTask,
  reconcileCrawl,
  reconcileOverdue,
} from '../src/site-health/lifecycle.ts';
import { crawlCadences } from '../src/site-health/refresh-cadence.ts';
import { siteWorkerSettings } from '../src/site-health/runtime.ts';
import { SiteHealthWorker } from '../src/workers/site-health-worker.ts';
import { scansWithNestedLoopsOnly } from './statement-log.ts';
import { testDatabase } from './support.ts';
import { FinalizeFixtures, type SiteSeed } from './site-health-finalize-fixtures.ts';

const db = testDatabase();
const fixtures = new FinalizeFixtures(db);
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});
const finalize = (seed: SiteSeed) => fixtures.terminalize(seed);

describe('terminal analysis publication', () => {
  it('terminalizes an empty plan exactly once with a null-score snapshot', async () => {
    const seed = await fixtures.crawl('running');
    await Promise.all([
      reconcileCrawl(db, seed.workspaceId, seed.crawlId),
      reconcileCrawl(db, seed.workspaceId, seed.crawlId),
    ]);
    expect(await tasksOf(seed.crawlId, 'finalize')).toHaveLength(1);
    expect(await Promise.all([finalize(seed), finalize(seed)])).toContain(true);
    const crawl = await db
      .selectFrom('site_crawls')
      .selectAll()
      .where('id', '=', seed.crawlId)
      .executeTakeFirstOrThrow();
    expect(crawl.status).toBe('failed');
    const snapshots = await db
      .selectFrom('site_health_snapshots')
      .selectAll()
      .where('crawl_id', '=', seed.crawlId)
      .execute();
    expect(snapshots).toHaveLength(1);
    expect(snapshots[0]!.web_fundamentals_score).toBeNull();
    expect(
      await db
        .selectFrom('site_crawl_events')
        .select('id')
        .where('crawl_id', '=', seed.crawlId)
        .where('event_type', '=', 'crawl.failed')
        .execute(),
    ).toHaveLength(1);
  });

  it('replaying snapshot publication cannot diverge the frozen summary', async () => {
    const seed = await fixtures.crawl();
    const crawl = await db
      .selectFrom('site_crawls')
      .selectAll()
      .where('id', '=', seed.crawlId)
      .executeTakeFirstOrThrow();
    const publish = () =>
      db.transaction().execute(async (trx) => {
        await trx
          .selectFrom('site_crawls')
          .select('id')
          .where('id', '=', seed.crawlId)
          .forUpdate()
          .execute();
        return persistCrawlSnapshot(trx, crawl, true);
      });
    expect(await publish()).toBe(true);
    const first = await db
      .selectFrom('site_crawls')
      .select('score_summary')
      .where('id', '=', seed.crawlId)
      .executeTakeFirstOrThrow();
    expect(await publish()).toBe(false);
    expect(
      await db
        .selectFrom('site_crawls')
        .select('score_summary')
        .where('id', '=', seed.crawlId)
        .executeTakeFirstOrThrow(),
    ).toEqual(first);
  });
  it('keeps the fetch attempt of a page whose current analysis is from an earlier crawl', async () => {
    const seed = await fixtures.crawl('completed');
    const page = await monitoredPage(seed, '/kept');
    await db
      .updateTable('site_page_analyses')
      .set({ finalized_at: new Date() })
      .where('id', '=', page.analysisId)
      .execute();
    await db
      .updateTable('monitored_site_urls')
      .set({ fill_order: 1 })
      .where('site_url_id', '=', page.id)
      .execute();
    const attemptId = await fixtures.attempt(seed, page.taskId, {
      outcome: 'success',
      error_code: '',
      status_code: 200,
    });
    const later = await fixtures.sibling(seed, { analyzed_url_count: 1 });
    await persistCrawlSnapshot(db, await crawlRow(later), true);
    expect(
      await db
        .selectFrom('site_health_snapshots')
        .select(['source_task_ids', 'source_attempt_ids'])
        .where('crawl_id', '=', later)
        .executeTakeFirstOrThrow(),
    ).toEqual({ source_task_ids: [page.taskId], source_attempt_ids: [attemptId] });
  });
  it('compares only with earlier usable, non-empty site crawls of the same scope', async () => {
    const seed = await fixtures.crawl('completed');
    const publish = async (values: Partial<Insertable<SiteCrawls>>) => {
      const crawlId = await fixtures.sibling(seed, { analyzed_url_count: 1, ...values });
      await persistCrawlSnapshot(db, await crawlRow(crawlId), true);
      return crawlId;
    };
    const changeOf = async (crawlId: string) =>
      record(
        (
          await db
            .selectFrom('site_health_snapshots')
            .select('change_summary')
            .where('crawl_id', '=', crawlId)
            .executeTakeFirstOrThrow()
        ).change_summary,
      );
    const scored = async (values: Partial<Insertable<SiteCrawls>>, score: number) => {
      const crawlId = await publish(values);
      await db
        .updateTable('site_health_snapshots')
        .set({ aeo_readiness_score: score })
        .where('crawl_id', '=', crawlId)
        .execute();
      return crawlId;
    };
    const comparable = await scored({}, 70);
    await scored({ status: 'failed' }, 11);
    await scored({ analyzed_url_count: 0 }, 12);
    await scored({ configuration: JSON.stringify({ root_registrable_domain: 'blog.test' }) }, 13);
    const rerun = await scored({}, 14);
    await db
      .updateTable('site_crawls')
      .set({ configuration: JSON.stringify({ page_rerun: true }) })
      .where('id', '=', rerun)
      .execute();
    const current = await publish({});
    const change = await changeOf(current);
    expect(change).toMatchObject({ state: 'measured', reason: 'comparable_snapshot' });
    expect(change.metrics).toContainEqual(
      expect.objectContaining({ key: 'aeo_readiness_score', previous: 70 }),
    );

    expect(await changeOf(comparable)).toMatchObject({
      state: 'unavailable',
      reason: 'no_comparable_snapshot',
    });
    const otherScope = await publish({
      configuration: JSON.stringify({ root_registrable_domain: 'other.test' }),
    });
    expect(await changeOf(otherScope)).toMatchObject({
      state: 'unavailable',
      reason: 'no_comparable_snapshot',
    });
    const late = await publish({ created_at: LONG_AGO });
    expect(await changeOf(late)).toMatchObject({
      state: 'unavailable',
      reason: 'no_comparable_snapshot',
    });
  });

  it('serializes concurrent finalization and preserves initial evaluation ownership', async () => {
    const seed = await fixtures.crawl('running');
    const page = await fixtures.page(
      seed,
      '/',
      {
        canonical_declarations: ['/'],
        links: { anchors: [] },
        hreflang_alternates: [],
      },
      { observed: true },
    );
    const sources = { sitemap_crawl_id: seed.crawlId, sitemap_observation_id: null };
    await db
      .updateTable('site_page_analyses')
      .set({ context_sources: JSON.stringify(sources) })
      .where('workspace_id', '=', seed.workspaceId)
      .where('id', '=', page.analysisId)
      .execute();
    await Promise.all([finalize(seed), finalize(seed)]);
    const analyses = await db
      .selectFrom('site_page_analyses')
      .selectAll()
      .where('crawl_id', '=', seed.crawlId)
      .execute();
    expect(analyses).toHaveLength(2);
    const final = analyses.find((row) => row.is_current)!;
    expect(final.supersedes_analysis_id).toBe(page.analysisId);
    expect(final.finalized_at).not.toBeNull();
    expect(final.context_sources).toEqual(sources);
    const evaluations = await db
      .selectFrom('site_rule_evaluations')
      .selectAll()
      .where('analysis_id', '=', page.analysisId)
      .execute();
    expect(new Set(final.source_evaluation_ids)).toEqual(new Set(evaluations.map((row) => row.id)));
    expect(
      evaluations.find((row) => row.rule_id === 'technical.canonical_integrity')?.outcome,
    ).toBe('unknown');
    expect(final.source_artifact_ids).toEqual([page.artifactId]);
  });

  it('counts graph-scope architecture issues in the snapshot and crawl summary', async () => {
    const seed = await fixtures.crawl();
    await fixtures.snapshot(seed, 'complete');
    await fixtures.page(seed, '/', {});
    await fixtures.page(seed, '/orphan/product', {});
    await fixtures.task(seed, 'link_metrics');
    await db
      .updateTable('site_crawls')
      .set({ score_summary: JSON.stringify({ issue_count: 0 }) })
      .where('id', '=', seed.crawlId)
      .execute();
    const settings = { ...siteWorkerSettings({}), concurrency: 1 };
    const worker = fixtures.worker(seed, { settings });
    expect(await worker.runOnce()).toBe(1);
    expect(await worker.runOnce()).toBe(1);
    const crawl = await db
      .selectFrom('site_crawls')
      .selectAll()
      .where('id', '=', seed.crawlId)
      .executeTakeFirstOrThrow();
    expect(await addArchitectureIssues(db, crawl)).toBe(false);
    const snapshot = await db
      .selectFrom('site_health_snapshots')
      .select(['issue_count', 'top_issues'])
      .where('crawl_id', '=', seed.crawlId)
      .executeTakeFirstOrThrow();
    expect(snapshot.issue_count).toBe(2);
    expect(
      (snapshot.top_issues as { rule_id: string }[]).map((row) => row.rule_id).toSorted(),
    ).toEqual(['architecture.orphan_pages', 'architecture.parentless_detail_pages']);
    const summary = await db
      .selectFrom('site_crawls')
      .select('score_summary')
      .where('id', '=', seed.crawlId)
      .executeTakeFirstOrThrow();
    expect(summary.score_summary).toEqual({ issue_count: 2 });
    const listed = await issues(
      db,
      await loadCrawl(db, seed.workspaceId, seed.crawlId),
      {
        query: null,
        severity: null,
        category: null,
        dimension: null,
        rule: null,
        siteUrlId: null,
        pageKind: null,
      },
      { limit: 10, cursor: null },
    );
    expect(listed.items.map((group) => group.rule_id).toSorted()).toEqual([
      'architecture.orphan_pages',
      'architecture.parentless_detail_pages',
    ]);
  });

  it('does not wait on internal links the crawler can never fetch', async () => {
    const seed = await fixtures.crawl('running');
    const anchor = (url: string) => ({ url, is_internal: true });
    const neverFetched = [anchor('https://app.example.test/'), anchor('/data/manifest.json')];
    const excludedOnly = await fixtures.page(seed, '/about', {
      links: { anchors: neverFetched },
    });
    const withPage = await fixtures.page(seed, '/guide', {
      links: { anchors: [...neverFetched, anchor('/pricing')] },
    });
    const hiddenMenu = await fixtures.page(seed, '/menu', {
      links: { anchors: [], unrendered_anchors: [anchor('/pricing')] },
    });
    const shell = await fixtures.page(seed, '/app-shell', {
      links: { anchors: [] },
      extraction: { state: 'unavailable', reason: 'client_rendering_required' },
    });
    await finalize(seed);
    const brokenLinks = async (analysisId: string) => {
      const row = await db
        .selectFrom('site_rule_evaluations')
        .select(['outcome', 'evidence', 'reason_code'])
        .where('analysis_id', '=', analysisId)
        .where('rule_id', '=', 'technical.broken_internal_link')
        .executeTakeFirstOrThrow();
      const evidence = row.evidence as { total_count: number };
      return [row.outcome, evidence.total_count, row.reason_code];
    };
    expect(await brokenLinks(excludedOnly.analysisId)).toEqual(['satisfied', 0, '']);
    expect(await brokenLinks(shell.analysisId)).toEqual([
      'unknown',
      0,
      'client_rendering_required',
    ]);
    expect(await brokenLinks(withPage.analysisId)).toEqual(['unknown', 1, 'insufficient_evidence']);
    expect(await brokenLinks(hiddenMenu.analysisId)).toEqual([
      'unknown',
      1,
      'insufficient_evidence',
    ]);
  });

  it('judges duplicate content and redirects from the persisted crawl evidence', async () => {
    const seed = await fixtures.crawl('running');
    const text = Array.from({ length: 80 }, (_, i) => `topic${i % 13} detail${i}`).join(' ');
    const page = (links: string[]) => ({
      has_html: true,
      delivery: { status_code: 200 },
      robots: { noindex: false },
      primary_content_text: text,
      links: { anchors: links.map((url) => ({ url, is_internal: true })) },
    });
    const root = await fixtures.page(seed, '/', { has_html: true, links: { anchors: [] } });
    const first = await fixtures.page(seed, '/a', page(['/old']));
    const copy = await fixtures.page(seed, '/b', page([]));
    await fixtures.redirect(seed, '/old', '/new');
    await fixtures.redirect(seed, '/loop');
    await finalize(seed);
    const evaluation = async (analysisId: string, ruleId: string) => {
      const row = await db
        .selectFrom('site_rule_evaluations')
        .select(['outcome', 'evidence'])
        .where('analysis_id', '=', analysisId)
        .where('rule_id', '=', ruleId)
        .executeTakeFirstOrThrow();
      const evidence = row.evidence as Record<string, unknown>;
      return [row.outcome, evidence.duplicates ?? evidence.failing_targets];
    };
    const url = (path: string) => `https://example.test${path}`;
    expect(await evaluation(first.analysisId, 'technical.duplicate_content')).toEqual([
      'missing',
      [{ url: url('/b'), match: 'exact', distance: 0 }],
    ]);
    expect(await evaluation(copy.analysisId, 'technical.duplicate_content')).toEqual([
      'missing',
      [{ url: url('/a'), match: 'exact', distance: 0 }],
    ]);
    expect(await evaluation(first.analysisId, 'technical.internal_link_redirect')).toEqual([
      'missing',
      [{ url: url('/old'), final_url: url('/new'), hops: 1 }],
    ]);
    expect(await evaluation(root.analysisId, 'technical.redirect_chain')).toEqual([
      'missing',
      [{ url: url('/loop'), reason: 'redirect_limit' }],
    ]);
  });

  it('files a redirecting link every page shares as one root issue keyed by the link', async () => {
    const seed = await fixtures.crawl('running');
    const page = (links: string[]) => ({
      has_html: true,
      links: { anchors: links.map((url) => ({ url, is_internal: true, region: 'footer' })) },
    });
    const root = await fixtures.page(seed, '/', page(['/screens']));
    const paths = ['/a', '/b', '/c', '/d', '/e'];
    const others = [];
    for (const path of paths)
      others.push(
        await fixtures.page(seed, path, page(path === '/a' ? ['/screens', '/old'] : ['/screens'])),
      ); // NOSONAR
    await fixtures.redirect(seed, '/screens', '/simulation');
    await fixtures.redirect(seed, '/old', '/new');
    await finalize(seed);
    const crawlIssues = await db
      .selectFrom('site_issues')
      .select(['rule_id', 'site_url_id'])
      .where('crawl_id', '=', seed.crawlId)
      .where('rule_id', 'in', [
        'technical.internal_link_redirect',
        'technical.sitewide_link_redirect',
      ])
      .orderBy('rule_id')
      .execute();
    expect(crawlIssues).toEqual([
      { rule_id: 'technical.internal_link_redirect', site_url_id: others[0]!.id },
      { rule_id: 'technical.sitewide_link_redirect', site_url_id: root.id },
    ]);
    const catalog = await issues(
      db,
      await loadCrawl(db, seed.workspaceId, seed.crawlId),
      {
        query: null,
        severity: null,
        category: null,
        dimension: null,
        rule: null,
        siteUrlId: null,
        pageKind: null,
      },
      { limit: 50, cursor: null },
    );
    const counts = catalog.items
      .filter((item) => item.rule_id.includes('link_redirect'))
      .map((item) => [item.rule_id, item.affected_url_count]);
    expect(counts).toEqual([
      ['technical.sitewide_link_redirect', 6],
      ['technical.internal_link_redirect', 1],
    ]);
    expect([catalog.summary.occurrence_count, catalog.summary.affected_url_count]).toEqual([2, 6]);
  });

  it('keeps the persisted issue currency equal to the current analyses’ evaluations across a re-analysis', async () => {
    const seed = await fixtures.crawl('running');
    const text = Array.from({ length: 80 }, (_, i) => `topic${i % 13} detail${i}`).join(' ');
    const copy = {
      has_html: true,
      delivery: { status_code: 200 },
      robots: { noindex: false },
      primary_content_text: text,
      links: { anchors: [] },
    };
    await fixtures.page(seed, '/', { has_html: true, links: { anchors: [] } });
    const first = await fixtures.page(seed, '/a', copy);
    const second = await fixtures.page(seed, '/b', copy);
    const derived = async () => {
      const { rows } = await sql<{ id: string }>`
        select i.id from site_issues i
        where i.workspace_id = ${seed.workspaceId} and i.crawl_id = ${seed.crawlId}
          and i.evaluation_id in (
            select unnest(a.source_evaluation_ids) from site_page_analyses a
            where a.workspace_id = ${seed.workspaceId} and a.crawl_id = ${seed.crawlId}
              and a.is_current
            union all
            select e.id from site_rule_evaluations e
            join site_observed_architectures o
              on o.id = e.source_architecture_id and o.workspace_id = e.workspace_id
            where o.workspace_id = ${seed.workspaceId} and o.crawl_id = ${seed.crawlId})
        order by i.id`.execute(db);
      return rows.map((row) => row.id);
    };
    const flagged = async () =>
      (
        await db
          .selectFrom('site_issues')
          .select('id')
          .where('crawl_id', '=', seed.crawlId)
          .where('is_current', '=', true)
          .orderBy('id')
          .execute()
      ).map((row) => row.id);
    const currentDuplicates = async () =>
      (
        await db
          .selectFrom('site_issues')
          .select('site_url_id')
          .where('crawl_id', '=', seed.crawlId)
          .where('rule_id', '=', 'technical.duplicate_content')
          .where('is_current', '=', true)
          .orderBy('site_url_id')
          .execute()
      ).map((row) => row.site_url_id);

    const catalogDuplicates = async () => {
      const rows = await db
        .selectFrom('site_issue_catalogs')
        .select('items')
        .where('crawl_id', '=', seed.crawlId)
        .execute();
      const group = rows
        .flatMap((row) => (Array.isArray(row.items) ? row.items : []))
        .map((item) => record(item))
        .find((item) => item.rule_id === 'technical.duplicate_content');
      return group?.affected_url_count ?? null;
    };

    await finalize(seed);
    expect(await flagged()).toEqual(await derived());
    expect(await currentDuplicates()).toEqual([first.id, second.id].toSorted());
    expect(await catalogDuplicates()).toBe(2);

    const crawl = await db
      .selectFrom('site_crawls')
      .selectAll()
      .where('id', '=', seed.crawlId)
      .executeTakeFirstOrThrow();
    const task = await db
      .selectFrom('site_crawl_tasks')
      .selectAll()
      .where('id', '=', first.taskId)
      .executeTakeFirstOrThrow();
    const facts = extractPageFacts(Buffer.from('<html><head><title>A</title></head></html>'), {
      finalUrl: 'https://example.test/a',
      contentType: 'text/html',
      statusCode: 200,
    });
    const scope = { ...task, site_url_id: first.id };
    await db.transaction().execute(async (trx) => {
      const result = analyzePage(facts, (await pageAnalysisInput(trx, crawl, scope)).context);
      await writePageAnalysis(trx, crawl, scope, first.artifactId, facts, result);
    });
    expect(await flagged()).toEqual(await derived());
    expect(await currentDuplicates()).toEqual([second.id]);
    expect(await catalogDuplicates()).toBe(1);

    await finalize(seed);
    expect(await flagged()).toEqual(await derived());
    expect(await currentDuplicates()).toEqual([second.id]);
  });

  it('lists a finished crawl from its kept page facts, and from the evidence once they are stale', async () => {
    const seed = await fixtures.crawl('running');
    const text = Array.from({ length: 80 }, (_, i) => `topic${i % 13} detail${i}`).join(' ');
    const copy = {
      has_html: true,
      delivery: { status_code: 200 },
      robots: { noindex: false },
      primary_content_text: text,
      links: { anchors: [] },
    };
    await fixtures.page(seed, '/', { has_html: true, links: { anchors: [] } }, { observed: true });
    const first = await fixtures.page(seed, '/a', copy, { observed: true });
    const second = await fixtures.page(seed, '/b', copy, { observed: true });
    await finalize(seed);
    const list = async (from = db) =>
      (await pages(from, seed.workspaceId, seed.crawlId, {}, 'url', { limit: 50, cursor: null }))
        .items;
    const catalog = () =>
      db.updateTable('site_issue_catalogs').where('crawl_id', '=', seed.crawlId);
    const kept = await list();
    expect(kept.map((page) => page.normalized_url)).toEqual([
      'https://example.test/',
      'https://example.test/a',
      'https://example.test/b',
    ]);
    expect(kept.find((page) => page.site_url_id === first.id)?.issue_count).toBeGreaterThan(0);
    const factScans = await scansWithNestedLoopsOnly(db, list, 'stored_facts');
    expect(Math.max(...factScans)).toBe(1);
    await catalog().set({ page_facts_at: null }).execute();
    expect(await list()).toEqual(kept);
    const crawl = await loadCrawl(db, seed.workspaceId, seed.crawlId);
    await db
      .insertInto('site_page_link_metrics')
      .values({
        id: randomUUID(),
        workspace_id: seed.workspaceId,
        project_id: seed.projectId,
        crawl_id: seed.crawlId,
        site_url_id: second.id,
        inbound_count: 3,
        outbound_count: 1,
        main_content_inbound_count: 2,
        main_content_outbound_count: 1,
        nofollow_inbound_count: 0,
        source_page_count: 3,
        authority_share: 0,
        authority_rank: 1,
        anchor_diagnostics: JSON.stringify([]),
        top_inbound: JSON.stringify([]),
        top_outbound: JSON.stringify([]),
        extractor_version: crawl.extractor_version,
        formula_version: policy.site_health.link_metrics.formula_version,
        created_at: new Date(),
      })
      .execute();
    const live = await list();
    await persistPageFacts(db, crawl);
    expect(await list()).toEqual(live);
    expect(live.map((page) => page.inbound_count)).toEqual([null, null, 3]);

    await catalog()
      .set({ page_issue_counts: [71, 72, 73] })
      .execute();
    expect((await list()).map((page) => page.issue_count).toSorted()).toEqual([71, 72, 73]);
    await catalog()
      .set({ updated_at: new Date(Date.now() + 1000) })
      .execute();
    expect(await list()).toEqual(live);

    await db
      .deleteFrom('site_url_observations')
      .where('crawl_id', '=', seed.crawlId)
      .where('site_url_id', '=', second.id)
      .execute();
    const listed = live.filter((page) => page.site_url_id !== second.id);
    expect(await list()).toEqual(listed);
    await persistPageFacts(db, crawl);
    expect(await list()).toEqual(listed);
  });

  it('does not publish another workspace through a mismatched crawl scope', async () => {
    const seed = await fixtures.crawl('running');
    const foreign = await fixtures.crawl('running');
    const page = await fixtures.page(seed, '/', {});
    const crawl = await db
      .selectFrom('site_crawls')
      .selectAll()
      .where('id', '=', seed.crawlId)
      .executeTakeFirstOrThrow();
    const mismatched = { ...crawl, workspace_id: foreign.workspaceId };
    const options = { crossPage: true, retiring: new Set<string>() };
    expect((await prepareFinalization(db, mismatched, options)).pendingIds).toEqual([]);
    expect(await appendFinalRevisions(db, mismatched, [page.analysisId], [])).toBe(0);
    const saved = () =>
      db
        .selectFrom('site_page_analyses')
        .select(['is_current', 'finalized_at'])
        .where('id', '=', page.analysisId)
        .executeTakeFirstOrThrow();
    expect(await saved()).toEqual({ is_current: true, finalized_at: null });
    expect((await prepareFinalization(db, crawl, options)).pendingIds).toEqual([page.analysisId]);
    expect(await appendFinalRevisions(db, crawl, [page.analysisId], [])).toBe(1);
    expect((await saved()).is_current).toBe(false);
  });
});

const LONG_AGO = new Date('2000-01-01T00:00:00Z');
const crawlRow = (id: string) =>
  db.selectFrom('site_crawls').selectAll().where('id', '=', id).executeTakeFirstOrThrow();
const tasksOf = (id: string, kind: string) =>
  db
    .selectFrom('site_crawl_tasks')
    .selectAll()
    .where('crawl_id', '=', id)
    .where('task_kind', '=', kind)
    .execute();
const snapshots = (id: string) =>
  db.selectFrom('site_health_snapshots').select('id').where('crawl_id', '=', id).execute();
const events = (id: string, type: string) =>
  db
    .selectFrom('site_crawl_events')
    .select('payload')
    .where('crawl_id', '=', id)
    .where('event_type', '=', type)
    .execute();
async function running(changes: Partial<Insertable<SiteCrawls>> = {}) {
  const seed = await fixtures.crawl('running');
  await db
    .updateTable('site_crawls')
    .set({ analysis_status: 'running', discovered_url_count: 2, completed_at: null, ...changes })
    .where('id', '=', seed.crawlId)
    .execute();
  return seed;
}
async function monitoredPage(seed: SiteSeed, path: string, facts: Record<string, unknown> = {}) {
  const member = await fixtures.analyzable(seed, path);
  await db.deleteFrom('site_crawl_tasks').where('id', '=', member.taskId).execute();
  const page = await fixtures.page(seed, path, facts, { siteUrlId: member.siteUrlId });
  await fixtures.evaluation(seed, page, 'technical.indexable', 'satisfied');
  return page;
}
const settled = (seed: SiteSeed, taskId: string) => ({
  id: taskId,
  crawl_id: seed.crawlId,
  workspace_id: seed.workspaceId,
});
const cadence = () => crawlCadences(siteWorkerSettings({}).scoreRefresh);
async function failedTask(
  seed: SiteSeed,
  failure: { path: string; error_code: string; kind?: string; status_code?: number },
) {
  const page = await fixtures.analyzable(seed, failure.path);
  const { error_code, kind = 'analyze', status_code } = failure;
  await db
    .updateTable('site_crawl_tasks')
    .set({ task_kind: kind, status: 'failed', error_code })
    .where('id', '=', page.taskId)
    .execute();
  if (status_code === undefined) return page;
  await fixtures.attempt(seed, page.taskId, { outcome: 'error', error_code, status_code });
  return page;
}

describe('crawl lifecycle', () => {
  it('refreshes the live summary while work remains, then terminalizes exactly once', async () => {
    const seed = await running();
    const done = await monitoredPage(seed, '/');
    const failed = await failedTask(seed, { path: '/failed', error_code: 'task_failed' });
    const pending = await fixtures.analyzable(seed, '/pending');
    await reconcileAfterTask(db, settled(seed, done.taskId), { cadence: cadence() });
    await reconcileAfterTask(db, settled(seed, failed.taskId), { cadence: cadence() });
    const live = await crawlRow(seed.crawlId);
    expect([live.status, live.failed_url_count]).toEqual(['running', 0]);
    expect(live.score_summary).toMatchObject({
      analyzed_count: 1,
      aeo_measurement_state: 'limited_evidence',
    });
    expect(await snapshots(seed.crawlId)).toHaveLength(0);
    await db
      .updateTable('site_crawl_tasks')
      .set({ status: 'failed', error_code: 'task_failed' })
      .where('id', '=', pending.taskId)
      .execute();
    await reconcileAfterTask(db, settled(seed, pending.taskId), { cadence: cadence() });
    expect((await crawlRow(seed.crawlId)).status).toBe('running');
    expect(await finalize(seed)).toBe(true);
    expect(await crawlRow(seed.crawlId)).toMatchObject({
      status: 'partially_completed',
      partial_reason: 'analysis_incomplete',
      analysis_status: 'partially_completed',
      analyzed_url_count: 1,
      failed_url_count: 2,
    });
    expect(await snapshots(seed.crawlId)).toHaveLength(1);
    expect((await crawlRow(seed.crawlId)).terminal_counters).toMatchObject({
      analyzed: 1,
      errors: 2,
      queued: 0,
      activity: { state: 'terminal', reason: 'terminal' },
    });
    expect(await events(seed.crawlId, 'crawl.completed')).toHaveLength(1);
    expect((await tasksOf(seed.crawlId, 'change_intel')).map((task) => task.status)).toEqual([
      'queued',
    ]);
    expect(await tasksOf(seed.crawlId, 'link_metrics')).toHaveLength(1);
  });

  it('does not count a policy exclusion or a page that is gone as an incomplete analysis', async () => {
    const seed = await running();
    await monitoredPage(seed, '/');
    await failedTask(seed, { path: '/account', error_code: 'url_admission_rejected' });
    await failedTask(seed, { path: '/products/retired', error_code: 'http_4xx', status_code: 404 });
    await finalize(seed);
    expect(await crawlRow(seed.crawlId)).toMatchObject({
      status: 'completed',
      partial_reason: '',
      analysis_status: 'completed',
      analyzed_url_count: 1,
      failed_url_count: 1,
    });
  });

  it('counts a page whose fetch failed as an error or exclusion, never as pending', async () => {
    const seed = await running();
    await monitoredPage(seed, '/');
    await failedTask(seed, { path: '/rate-limited', error_code: 'http_4xx' });
    await failedTask(seed, { path: '/policies/privacy-policy', error_code: 'robots_denied' });
    await finalize(seed);
    const snapshot = await db
      .selectFrom('site_health_snapshots')
      .select(['status_counts', 'eligibility_totals'])
      .where('crawl_id', '=', seed.crawlId)
      .executeTakeFirstOrThrow();
    expect(snapshot).toEqual({
      status_counts: { audited: 1, blocked: 0, excluded: 1, error: 1, pending: 0 },
      eligibility_totals: { eligible: 1, blocked: 0, unknown: 1, excluded: 1 },
    });
  });

  it('fails a page rerun or a site crawl whose every analysis failed', async () => {
    const failAnalysis = (seed: SiteSeed, path: string) =>
      failedTask(seed, { path, error_code: 'task_failed' });
    const rerun = await running({
      configuration: JSON.stringify({ page_rerun: true }),
      discovery_status: 'completed',
      discovered_url_count: 1,
    });
    await failAnalysis(rerun, '/rerun');
    const site = await running();
    const root = await fixtures.task(site, 'site_setup');
    await db
      .updateTable('site_crawl_tasks')
      .set({ status: 'succeeded' })
      .where('id', '=', root)
      .execute();
    await failAnalysis(site, '/a');
    await failAnalysis(site, '/b');
    await finalize(rerun);
    await finalize(site);
    for (const seed of [rerun, site]) {
      expect(await crawlRow(seed.crawlId)).toMatchObject({
        status: 'failed',
        analysis_status: 'failed',
        analyzed_url_count: 0,
      });
      expect(await events(seed.crawlId, 'crawl.failed')).toHaveLength(1);
      expect(await tasksOf(seed.crawlId, 'change_intel')).toHaveLength(0);
    }
  });

  it('drains a page rerun without a project snapshot or a one-page score summary', async () => {
    const rerun = await running({
      configuration: JSON.stringify({ page_rerun: true }),
      discovery_status: 'completed',
      discovered_url_count: 1,
    });
    const page = await monitoredPage(rerun, '/');
    const pending = await fixtures.analyzable(rerun, '/pending');
    await reconcileAfterTask(db, settled(rerun, page.taskId), { cadence: cadence() });
    expect((await crawlRow(rerun.crawlId)).score_summary).toBeNull();
    await db
      .updateTable('site_crawl_tasks')
      .set({ status: 'failed', error_code: 'task_failed' })
      .where('id', '=', pending.taskId)
      .execute();
    await finalize(rerun);
    expect(await crawlRow(rerun.crawlId)).toMatchObject({
      status: 'partially_completed',
      analyzed_url_count: 1,
      score_summary: null,
    });
    expect(await snapshots(rerun.crawlId)).toHaveLength(0);
    expect(await tasksOf(rerun.crawlId, 'change_intel')).toHaveLength(1);

    const site = await running();
    await monitoredPage(site, '/');
    await finalize(site);
    expect((await crawlRow(site.crawlId)).score_summary).toMatchObject({ analyzed_count: 1 });
    expect(await snapshots(site.crawlId)).toHaveLength(1);
  });

  it('counts a rerun page once, by its latest generation', async () => {
    const seed = await running();
    const page = await monitoredPage(seed, '/');
    const earlier = await fixtures.task(seed, 'analyze');
    const latest = await db
      .updateTable('site_crawl_tasks')
      .set({ generation: 1 })
      .where('id', '=', page.taskId)
      .returning(['url_hash', 'site_url_id'])
      .executeTakeFirstOrThrow();
    await db
      .updateTable('site_crawl_tasks')
      .set({ ...latest, status: 'failed', error_code: 'task_failed' })
      .where('id', '=', earlier)
      .execute();
    await finalize(seed);
    expect(await crawlRow(seed.crawlId)).toMatchObject({
      status: 'completed',
      analysis_status: 'completed',
      partial_reason: '',
      analyzed_url_count: 1,
      failed_url_count: 0,
    });
  });

  it('marks the inventory complete only when the provider map listed the whole site', async () => {
    const discovered = async (partial: boolean) => {
      const urlMap = { state: 'mapped', url_count: 0, partial };
      const seed = await running({
        discovery_status: 'running',
        discovered_url_count: 1,
        site_facts: JSON.stringify({ url_map: urlMap }),
      });
      const setup = await fixtures.task(seed, 'site_setup');
      await db
        .updateTable('site_crawl_tasks')
        .set({ status: 'succeeded' })
        .where('id', '=', setup)
        .execute();
      await fixtures.page(seed, '/', {}, { observed: true });
      await finalize(seed);
      return crawlRow(seed.crawlId);
    };
    expect(await discovered(false)).toMatchObject({
      status: 'completed',
      inventory_complete: true,
    });
    expect(await discovered(true)).toMatchObject({ inventory_complete: false });
  });

  it('hands analytics the crawl identity when no page was analyzed', async () => {
    const seed = await running({ analysis_status: 'pending' });
    await finalize(seed);
    expect((await crawlRow(seed.crawlId)).status).toBe('completed');
    expect(await tasksOf(seed.crawlId, 'change_intel')).toHaveLength(0);
    const handoff = await db
      .selectFrom('analytics_tasks')
      .select(['task_kind', 'payload'])
      .where('project_id', '=', seed.projectId)
      .execute();
    expect(handoff).toContainEqual({
      task_kind: 'opportunity_refresh',
      payload: expect.objectContaining({ trigger_kind: 'site_crawl', trigger_id: seed.crawlId }),
    });
  });

  it('ignores a settled task named under another workspace', async () => {
    const seed = await running();
    const foreign = await running();
    const page = await monitoredPage(seed, '/');
    await reconcileAfterTask(
      db,
      { ...settled(seed, page.taskId), workspace_id: foreign.workspaceId },
      { cadence: cadence() },
    );
    expect(await crawlRow(seed.crawlId)).toMatchObject({ status: 'running', score_summary: null });
  });

  it('fails the tasks of an overdue crawl and settles it on its evidence, sparing a young crawl', async () => {
    const overdue = await running({ started_at: LONG_AGO, created_at: LONG_AGO });
    await monitoredPage(overdue, '/');
    const wedged = await fixtures.analyzable(overdue, '/wedged');
    await db
      .updateTable('site_crawl_tasks')
      .set({
        status: 'running',
        lease_owner: 'live',
        lease_expires_at: new Date(Date.now() + 60_000),
      })
      .where('id', '=', wedged.taskId)
      .execute();
    const young = await running({ started_at: new Date() });
    const queued = await fixtures.task(young, 'analyze');
    await reconcileOverdue(db, { ...siteWorkerSettings({}).lifecycle, batch: 50 });
    expect(
      (await tasksOf(overdue.crawlId, 'analyze')).find((task) => task.id === wedged.taskId),
    ).toMatchObject({ status: 'failed', error_code: 'crawl_overdue', lease_owner: null });
    expect(await finalize(overdue)).toBe(true);
    expect((await crawlRow(overdue.crawlId)).status).toBe('partially_completed');
    expect((await crawlRow(young.crawlId)).status).toBe('running');
    expect(
      (await tasksOf(young.crawlId, 'analyze')).find((task) => task.id === queued)?.status,
    ).toBe('queued');
  });

  it('a drain over an empty queue still terminalizes a stalled crawl', async () => {
    const stalled = await running({ updated_at: LONG_AGO });
    const worker = new SiteHealthWorker(db, {
      settings: { ...siteWorkerSettings({}), concurrency: 1, poll: 0 },
    });
    vi.spyOn(worker.queue, 'claim').mockResolvedValue([]);
    expect(await worker.runUntilIdle(new AbortController().signal)).toBe(0);
    expect((await tasksOf(stalled.crawlId, 'finalize')).map((task) => task.status)).toEqual([
      'queued',
    ]);
    expect(await finalize(stalled)).toBe(true);
    expect((await crawlRow(stalled.crawlId)).status).toBe('completed');
    expect(await snapshots(stalled.crawlId)).toHaveLength(1);
  });

  it('publishes a cancelled run once and leaves a cancel without evidence unpublished', async () => {
    const seed = await fixtures.crawl('cancelled');
    const page = await monitoredPage(seed, '/', { canonical_url: 'https://example.test/' });
    const plain = await fixtures.crawl('cancelled');
    await monitoredPage(plain, '/');
    const empty = await fixtures.crawl('cancelled');
    await publishCancelledCrawls(db, { batch: 50, cancelledWindowSeconds: 3600 });
    for (const crawl of [seed, plain, empty]) await finalize(crawl); // NOSONAR
    await publishCancelledCrawls(db, { batch: 50, cancelledWindowSeconds: 3600 });
    expect(await snapshots(seed.crawlId)).toHaveLength(1);
    expect(await tasksOf(seed.crawlId, 'finalize')).toHaveLength(1);
    expect(await tasksOf(empty.crawlId, 'finalize')).toHaveLength(0);
    const final = (crawlId: string) =>
      db
        .selectFrom('site_page_analyses')
        .selectAll()
        .where('crawl_id', '=', crawlId)
        .where('is_current', '=', true)
        .executeTakeFirstOrThrow();
    const canonicalCheck = (analysis: { expected_checkpoint_profile: unknown }) =>
      (analysis.expected_checkpoint_profile as { check_id: string }[]).find(
        (entry) => entry.check_id === 'technical.canonical_integrity',
      );
    const current = await final(seed.crawlId);
    expect(current.supersedes_analysis_id).toBe(page.analysisId);
    expect(current.finalized_at).not.toBeNull();
    expect(canonicalCheck(current)).toMatchObject({
      outcome: 'unknown',
      reason: 'crawl_not_finalized',
      web_membership: true,
    });
    expect(canonicalCheck(await final(plain.crawlId))).toMatchObject({
      outcome: 'not_applicable',
      reason: 'no_canonical',
    });
    expect((await crawlRow(seed.crawlId)).score_summary).toMatchObject({
      analyzed_count: 1,
      selected_count: 1,
    });
    expect(await tasksOf(seed.crawlId, 'change_intel')).toHaveLength(1);
    expect(await snapshots(empty.crawlId)).toHaveLength(0);
    expect((await crawlRow(empty.crawlId)).score_summary).toBeNull();
  });

  it('publishes a cancelled page rerun once, without a snapshot or score summary', async () => {
    const rerun = await fixtures.crawl('cancelled');
    await db
      .updateTable('site_crawls')
      .set({ configuration: JSON.stringify({ page_rerun: true }) })
      .where('id', '=', rerun.crawlId)
      .execute();
    const page = await monitoredPage(rerun, '/');
    await publishCancelledCrawls(db, { batch: 50, cancelledWindowSeconds: 3600 });
    await finalize(rerun);
    await publishCancelledCrawls(db, { batch: 50, cancelledWindowSeconds: 3600 });
    expect(await tasksOf(rerun.crawlId, 'finalize')).toHaveLength(1);
    const current = await db
      .selectFrom('site_page_analyses')
      .select(['supersedes_analysis_id'])
      .where('crawl_id', '=', rerun.crawlId)
      .where('is_current', '=', true)
      .executeTakeFirstOrThrow();
    expect(current.supersedes_analysis_id).toBe(page.analysisId);
    expect(await tasksOf(rerun.crawlId, 'change_intel')).toHaveLength(1);
    expect(await snapshots(rerun.crawlId)).toHaveLength(0);
    expect((await crawlRow(rerun.crawlId)).score_summary).toBeNull();
  });
});
