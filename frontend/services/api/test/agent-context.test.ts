import { randomUUID } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { asOwner, testDatabase } from './support.ts';
import { SiteFixtures } from './site-health-fixtures.ts';
import { readAgentContext } from '../src/agent/context-adapter.ts';
import { selectContentFragments } from '../src/site-health/reads/content-fragments.ts';
import { policy } from '../src/config.ts';
import { issueGroupId } from '../src/site-health/reads/rules.ts';
import { refreshIssueCurrency } from '../src/site-health/issue-currency.ts';
import { loadCrawl } from '../src/site-health/reads/crawl.ts';

describe('Agent persisted context binding', () => {
  const db = testDatabase(),
    fixtures = new SiteFixtures(db);
  afterAll(async () => {
    await fixtures.cleanup();
    await db.destroy();
  });
  it('resolves full issue counts with a labeled sample and exact page scope', async () => {
    const seed = await fixtures.crawl();
    const rule = policy.site_health.rule_catalog.find(
      (item) => item.rule_id === 'technical.title_present',
    )!;
    let firstPage = '';
    for (let index = 0; index < 119; index++) {
      const page = await fixtures.page(seed, `/issue-${index}`, { title: '' });
      firstPage ||= page.id;
      const evaluationId = await fixtures.evaluation(seed, page, rule.rule_id, 'missing');
      await db
        .insertInto('site_issues')
        .values({
          id: randomUUID(),
          workspace_id: seed.workspaceId,
          project_id: seed.projectId,
          crawl_id: seed.crawlId,
          site_url_id: page.id,
          analysis_id: page.analysisId,
          evaluation_id: evaluationId,
          source_artifact_id: page.artifactId,
          rule_id: rule.rule_id,
          rule_version: rule.rule_version,
          dimension: rule.dimension,
          category: rule.category,
          severity: rule.severity,
          description: rule.description,
          remediation: rule.remediation,
          analyzer_version: policy.site_health.versions.analyzer,
          created_at: new Date(),
        })
        .execute();
    }
    await db
      .updateTable('site_page_analyses')
      .set({ finalized_at: new Date() })
      .where('crawl_id', '=', seed.crawlId)
      .execute();
    await refreshIssueCurrency(db, await loadCrawl(db, seed.workspaceId, seed.crawlId));
    const ref = {
      crawl_id: seed.crawlId,
      group_id: issueGroupId(seed.crawlId, rule.rule_id),
    };
    const aggregate = await readAgentContext(
      db,
      seed,
      { issue_group_reference: ref },
      'Analyze and plan',
    );
    expect(aggregate.sections?.issue_group).toMatchObject({
      affected_url_count: 119,
      sample: { total_occurrences: 119, supplied_occurrences: 10, complete: false },
      remediation: rule.remediation,
    });
    const page = await readAgentContext(
      db,
      seed,
      { issue_group_reference: { ...ref, site_url_id: firstPage } },
      'Analyze this page',
    );
    expect(page.sections?.issue_group).toMatchObject({
      selected_site_url_id: firstPage,
      occurrences: [{ site_url_id: firstPage }],
    });
    const newerCrawl = await fixtures.sibling(seed);
    await expect(
      readAgentContext(
        db,
        seed,
        {
          issue_group_reference: ref,
          site_facts_reference: { crawl_id: newerCrawl },
        },
        'Analyze',
      ),
    ).rejects.toMatchObject({ code: 'agent_context_conflict' });
    const matching = await readAgentContext(
      db,
      seed,
      {
        issue_group_reference: ref,
        site_facts_reference: { crawl_id: seed.crawlId },
      },
      'Analyze',
    );
    expect(matching.summary.crawl_id).toBe(seed.crawlId);
    const siblingProject = await fixtures.project(seed.workspaceId);
    await expect(
      readAgentContext(
        db,
        { ...seed, projectId: siblingProject },
        { issue_group_reference: ref },
        'Analyze',
      ),
    ).rejects.toMatchObject({ code: 'agent_context_unavailable' });
    await expect(
      readAgentContext(
        db,
        seed,
        { issue_group_reference: { ...ref, site_url_id: randomUUID() } },
        'Analyze',
      ),
    ).rejects.toMatchObject({ code: 'agent_context_unavailable' });
  }, 60000);
  it('retains a selected crawl when a newer crawl arrives, including unavailable robots evidence', async () => {
    const seed = await fixtures.crawl();
    await fixtures.sibling(seed, { created_at: new Date(Date.now() + 1000) });
    const context = await readAgentContext(
      db,
      seed,
      { site_facts_reference: { crawl_id: seed.crawlId } },
      'Explain robots',
    );
    expect(context.sections?.site_facts).toMatchObject({
      crawl_id: seed.crawlId,
      state: 'unavailable',
      reason: 'robots_not_observed',
    });
    expect(context.summary.crawl_id).toBe(seed.crawlId);
    const sibling = await fixtures.project(seed.workspaceId);
    await expect(
      readAgentContext(
        db,
        { ...seed, projectId: sibling },
        { site_facts_reference: { crawl_id: seed.crawlId } },
        'Explain',
      ),
    ).rejects.toMatchObject({ code: 'agent_context_unavailable' });
  });
  it('reads the current crawl past a later page rerun and ranks an explicit target before lexical matches and brand background', async () => {
    const seed = await fixtures.crawl();
    const home = await fixtures.page(seed, '/', {
      title: 'Home',
      body: { text: 'Brand background' },
    });
    const relevant = await fixtures.page(seed, '/pricing', {
      title: 'Pricing guide',
      body: { text: 'Costs pricing plans' },
    });
    const target = await fixtures.page(seed, '/product', {
      title: 'Product\u0001 title',
      headings: { h1_texts: ['Product heading'] },
      body: { text: 'Current\nproduct content' },
    });
    await db
      .updateTable('site_page_analyses')
      .set({ finalized_at: new Date() })
      .where('workspace_id', '=', seed.workspaceId)
      .where('crawl_id', '=', seed.crawlId)
      .execute();
    const rerunId = await fixtures.sibling(seed, {
      configuration: JSON.stringify({ page_rerun: true }),
      created_at: new Date(Date.now() + 1000),
    });
    await fixtures.page({ ...seed, crawlId: rerunId }, '/pricing-guide', {
      title: 'Rerun pricing guide',
      body: { text: 'Pricing guide re-read' },
    });
    await db
      .updateTable('site_page_analyses')
      .set({ finalized_at: new Date() })
      .where('workspace_id', '=', seed.workspaceId)
      .where('crawl_id', '=', rerunId)
      .execute();
    const selection = await selectContentFragments(
      db,
      seed,
      'pricing guide',
      'http://example.test/product/',
    );
    expect(selection.pages.map((page) => page.site_url_id)).toEqual([
      target.id,
      relevant.id,
      home.id,
    ]);
    expect(selection.pages[0]).toMatchObject({
      title: 'Product title',
      body_text: 'Current product content',
    });
    expect(selection.summary).toMatchObject({
      crawl_id: seed.crawlId,
      provenance: [
        { artifact_id: target.artifactId, analysis_id: target.analysisId },
        { artifact_id: relevant.artifactId },
        {},
      ],
    });
    const context = await readAgentContext(
      db,
      { ...seed, userId: seed.userId },
      { target_site_url_id: target.id },
      'pricing guide',
    );
    expect(context.sections?.target_page).toMatchObject({ body_text: 'Current product content' });
    expect(context.summary).toMatchObject({
      target_url: 'https://example.test/product',
      crawl_page_count: 3,
      related_page_count: 2,
    });
  });
  it('reports no usable crawl when the current crawl holds no content pages, and reads an older crawl only when named', async () => {
    const seed = await fixtures.crawl();
    const pricing = await fixtures.page(seed, '/pricing', {
      title: 'Pricing guide',
      body: { text: 'Costs pricing plans' },
    });
    await db
      .updateTable('site_page_analyses')
      .set({ finalized_at: new Date() })
      .where('workspace_id', '=', seed.workspaceId)
      .where('crawl_id', '=', seed.crawlId)
      .execute();
    await fixtures.sibling(seed, { created_at: new Date(Date.now() + 1000) });

    const current = await selectContentFragments(db, seed, 'pricing guide');
    expect(current.pages).toEqual([]);
    expect(current.summary.omissions).toEqual([{ reason: 'no_usable_crawl' }]);
    const named = await selectContentFragments(db, seed, 'pricing guide', '', seed.crawlId);
    expect(named.pages.map((page) => page.site_url_id)).toEqual([pricing.id]);

    await fixtures.monitor(seed, [pricing.id]);
    const failed = await fixtures.sibling(seed, {
      status: 'failed',
      created_at: new Date(Date.now() + 500),
    });
    const unusable = await selectContentFragments(db, seed, 'pricing guide', '', failed);
    expect(unusable.summary).toMatchObject({
      crawl_id: failed,
      omissions: [{ reason: 'no_usable_crawl' }],
    });
  });
  it("treats an address on the project's site in the message as the target page, with a longer excerpt", async () => {
    const seed = await fixtures.crawl();
    const copy = 'Every plan includes support. '.repeat(200).trim();
    await fixtures.page(seed, '/pricing', { title: 'Pricing', body: { text: copy } });
    await fixtures.page(seed, '/about', { title: 'About', body: { text: copy } });
    await db
      .updateTable('site_page_analyses')
      .set({ finalized_at: new Date() })
      .where('crawl_id', '=', seed.crawlId)
      .execute();
    const context = await readAgentContext(
      db,
      seed,
      {},
      'Tighten the copy on www.example.test/pricing/?utm_source=mail, and email kerry@example.test when done.',
    );
    expect(context.summary).toMatchObject({ target_url: 'https://www.example.test/pricing/' });
    expect(context.sections?.target_page).toMatchObject({
      title: 'Pricing',
      body_text: copy.slice(0, policy.agent_context.content_context_target_body_chars),
    });
    const related = context.sections?.related_site as { title: string; body_text: string }[];
    expect(related.map((page) => [page.title, page.body_text.length])).toEqual([
      ['About', policy.agent_context.content_context_per_page_body_chars],
    ]);
    for (const request of ['Compare us with https://rival.test/pricing', 'Mail kerry@example.test'])
      expect((await readAgentContext(db, seed, {}, request)).summary).toMatchObject({
        target_url: null,
      });
  });
  it('refuses explicit origins from a sibling project and records absent crawl evidence', async () => {
    const seed = await fixtures.crawl(),
      foreign = await fixtures.crawl();
    const page = await fixtures.page(foreign, '/foreign', { title: 'Private page' });
    const scope = { ...seed, userId: seed.userId };
    const origins: Record<string, string>[] = [
      { target_site_url_id: page.id },
      { opportunity_id: randomUUID() },
      { demand_signal_id: randomUUID() },
    ];
    for (const refs of origins)
      await expect(readAgentContext(db, scope, refs, 'Write')).rejects.toMatchObject({
        code: 'agent_context_unavailable',
      });
    const context = await readAgentContext(db, scope, {}, 'Write');
    expect(context.summary).toMatchObject({
      omissions: [{ reason: 'no_usable_crawl' }],
      crawl_page_count: 0,
    });
    expect(context.related_site_block).toBe('');
  });
  it('keeps the same highest-ranked pages when the background crawl exceeds its candidate cap', async () => {
    const seed = await fixtures.crawl();
    for (let index = 0; index < policy.agent_context.content_context_max_pages; index++) {
      await fixtures.page(seed, `/pricing-${index}`, {
        title: 'Pricing plans',
        body: { text: 'Costs and plans' },
      });
    }
    const finalize = () =>
      db
        .updateTable('site_page_analyses')
        .set({ finalized_at: new Date() })
        .where('crawl_id', '=', seed.crawlId)
        .execute();
    await finalize();
    const before = await selectContentFragments(db, seed, 'pricing plans');
    const candidates =
      policy.agent_context.content_context_max_pages +
      policy.agent_context.content_context_candidate_margin;
    for (let index = 0; index <= candidates; index++) {
      await fixtures.page(seed, `/background-${index}`, {
        title: 'Other content',
        body: { text: 'Background' },
      });
    }
    await finalize();
    const after = await selectContentFragments(db, seed, 'pricing plans');
    expect(after.pages).toEqual(before.pages);
    expect(after.summary.omissions).toContainEqual({ reason: 'candidate_limit', count: 11 });
  });
  it('keeps pages without facts out of the shortlist', async () => {
    const seed = await fixtures.crawl();
    const { content_context_max_pages: max, content_context_candidate_margin: margin } =
      policy.agent_context;
    for (let index = 0; index <= max + margin; index++)
      await fixtures.page(seed, `/a-failed-${index}`, {});
    const page = await fixtures.page(seed, '/zz-about', { title: 'About us' });
    await asOwner((owner) =>
      owner
        .updateTable('site_fetch_artifacts')
        .set({ normalized_facts: null })
        .where('crawl_id', '=', seed.crawlId)
        .where('final_url', 'like', '%/a-failed-%')
        .execute(),
    );
    await db
      .updateTable('site_page_analyses')
      .set({ finalized_at: new Date() })
      .where('crawl_id', '=', seed.crawlId)
      .execute();
    const selection = await selectContentFragments(db, seed);
    expect(selection.pages.map((row) => row.site_url_id)).toEqual([page.id]);
  });
  it('keeps the target first when other titles match more query terms than its score', async () => {
    const seed = await fixtures.crawl();
    const { content_context_max_pages: max, content_context_candidate_margin: margin } =
      policy.agent_context;
    const words = Array.from({ length: 60 }, (_, index) => `term${index}`).join(' ');
    const target = await fixtures.page(seed, '/target', { title: 'Unrelated' });
    for (let index = 0; index <= max + margin; index++)
      await fixtures.page(seed, `/match-${index}`, { title: words });
    await db
      .updateTable('site_page_analyses')
      .set({ finalized_at: new Date() })
      .where('crawl_id', '=', seed.crawlId)
      .execute();
    const selection = await selectContentFragments(db, seed, words, 'https://example.test/target');
    expect(selection.pages[0]?.site_url_id).toBe(target.id);
  });
  it('reads facts only for the pages ranked top on cheap columns, keeping the target', async () => {
    const seed = await fixtures.crawl();
    const { content_context_max_pages: max, content_context_candidate_margin: margin } =
      policy.agent_context;
    const candidates = max + margin + 1,
      fillers = candidates * 3;
    const target = await fixtures.page(seed, '/target', { title: 'Unrelated' });
    const guide = await fixtures.page(seed, '/zz-guide', { title: 'Pricing plans' });
    const unread: string[] = [];
    for (let index = 0; index < fillers; index++) {
      const late = index >= candidates;
      const page = await fixtures.page(seed, `/filler-${String(index).padStart(3, '0')}`, {
        title: 'Other content',
        body: { text: late ? 'pricing plans pricing plans' : 'Background' },
      });
      if (late) unread.push(page.id);
    }
    await db
      .updateTable('site_page_analyses')
      .set({ finalized_at: new Date() })
      .where('crawl_id', '=', seed.crawlId)
      .execute();
    const selection = await selectContentFragments(
      db,
      seed,
      'pricing plans',
      'https://example.test/target',
    );
    const ids = selection.pages.map((page) => page.site_url_id);
    expect(ids.slice(0, 2)).toEqual([target.id, guide.id]);
    expect(ids).toHaveLength(max);
    expect(ids.filter((id) => unread.includes(id))).toEqual([]);
    expect(selection.summary.omissions).toContainEqual({
      reason: 'candidate_limit',
      count: fillers + 2 - candidates,
    });
  });
  it('resolves an exact readiness gap to finalized evidence and refuses a conflicting target', async () => {
    const seed = await fixtures.crawl();
    const page = await fixtures.page(seed, '/product', { title: 'Product' }),
      other = await fixtures.page(seed, '/other', { title: 'Other' });
    const evaluationId = await fixtures.evaluation(
      seed,
      page,
      'technical.title_present',
      'missing',
    );
    await db
      .updateTable('site_rule_evaluations')
      .set({ evidence: JSON.stringify({ title: '', meta_description: 'Captured fallback' }) })
      .where('id', '=', evaluationId)
      .execute();
    await db
      .updateTable('site_page_analyses')
      .set({ finalized_at: new Date(), source_artifact_ids: [page.artifactId] })
      .where('workspace_id', '=', seed.workspaceId)
      .where('id', '=', page.analysisId)
      .execute();
    const ref = {
      project_id: seed.projectId,
      crawl_id: seed.crawlId,
      site_url_id: page.id,
      source_analysis_id: page.analysisId,
      dimension: 'metadata',
      checkpoint_ids: ['technical.title_present'],
    };
    const context = await readAgentContext(db, seed, { site_health_reference: ref }, 'Fix title');
    const otherCrawl = await fixtures.sibling(seed);
    await expect(
      readAgentContext(
        db,
        seed,
        {
          site_health_reference: ref,
          site_facts_reference: { crawl_id: otherCrawl },
        },
        'Fix title',
      ),
    ).rejects.toMatchObject({ code: 'agent_context_conflict' });
    expect(context.sections?.site_health).toMatchObject({
      source_analysis_id: page.analysisId,
      source_evaluation_ids: [evaluationId],
      source_artifact_ids: [page.artifactId],
      target_fields: ['title'],
      suggested_skill_id: 'content_page',
      captured_values: ['Captured fallback'],
    });
    await expect(
      readAgentContext(
        db,
        seed,
        { site_health_reference: ref, target_site_url_id: other.id },
        'Fix title',
      ),
    ).rejects.toMatchObject({ code: 'agent_context_conflict' });
    const foreign = await fixtures.crawl();
    await expect(
      readAgentContext(db, foreign, { site_health_reference: ref }, 'Fix title'),
    ).rejects.toMatchObject({ code: 'agent_context_unavailable' });
  });
});
