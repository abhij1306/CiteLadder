import { isActiveCrawl } from '@citeladder/contracts/site-health';
import { sql } from 'kysely';
import { z } from 'zod';

import type { Database } from '../db/database.ts';
import { catalogItems, issueSummary, unfilteredIssues, type IssueScope } from './reads/issues.ts';
import { auditedPagesView, inventoryCrawlIds, viewIssuesSql } from './reads/crawl.ts';
import { aeoChecksSql, linkSetSql } from './reads/page-facts.ts';
import { issueGroupId, siteLevelRuleOf } from './reads/rules.ts';
import type { Crawl } from './site-task.ts';

const SNIPPET_FACTS: Readonly<Record<string, readonly string[]>> = {
  'web.accessibility_form_names': ['accessibility', 'controls_missing_accessible_name_snippet'],
};

const snippetSchema = z.object({ html: z.string().min(1), truncated: z.boolean() });

export const referenceSnippetSchema = z.object({
  group_id: z.string(),
  rule_id: z.string(),
  page_url: z.string(),
  site_url_id: z.string(),
  issue_id: z.string(),
  source_artifact_id: z.string(),
  html: z.string(),
  truncated: z.boolean(),
});
type IssueReferenceSnippet = z.infer<typeof referenceSnippetSchema>;

type PageScope = Omit<IssueScope, 'filters'>;

async function firstSnippetRow(
  db: Database,
  { crawl, pages }: PageScope,
  family: { ruleId: string; path: readonly string[] },
) {
  const { rows } = await sql<{
    issue_id: string;
    site_url_id: string;
    source_artifact_id: string;
    page_url: string;
    snippet: unknown;
  }>`
    with affected as materialized (
      select i.id, i.crawl_id, i.site_url_id, i.source_artifact_id, u.normalized_url,
        coalesce(nullif(u.display_url, ''), u.normalized_url) as page_url
      from site_issues i
      join site_urls u on u.workspace_id = i.workspace_id and u.id = i.site_url_id
      where ${viewIssuesSql(crawl, 'i', pages)}
        and i.rule_id = ${family.ruleId}
    )
    -- The family's pages in URL order, each fetch read only until one carries a
    -- snippet: ordering by URL first drove the plan from every project URL.
    select x.id as issue_id, x.site_url_id, x.source_artifact_id, x.page_url, s.snippet
    from (select * from affected order by normalized_url, id) x
    cross join lateral (
      select f.normalized_facts #> ${family.path}::text[] as snippet
      from site_fetch_artifacts f
      where f.workspace_id = ${crawl.workspace_id} and f.crawl_id = x.crawl_id
        and f.id = x.source_artifact_id
    ) s
    where jsonb_typeof(s.snippet) = 'object'
    order by x.normalized_url, x.id limit 1`.execute(db);
  return rows[0];
}

async function referenceSnippets(db: Database, scope: PageScope): Promise<IssueReferenceSnippet[]> {
  const { crawl } = scope;
  const snippets: IssueReferenceSnippet[] = [];
  for (const [ruleId, path] of Object.entries(SNIPPET_FACTS)) {
    const row = await firstSnippetRow(db, scope, { ruleId, path }); // NOSONAR
    const snippet = snippetSchema.safeParse(row?.snippet);
    if (!row || !snippet.success) continue;
    snippets.push({
      group_id: issueGroupId(crawl.id, ruleId),
      rule_id: ruleId,
      page_url: row.page_url,
      site_url_id: row.site_url_id,
      issue_id: row.issue_id,
      source_artifact_id: row.source_artifact_id,
      ...snippet.data,
    });
  }
  return snippets;
}

async function computeIssueCatalog(db: Database, crawl: Crawl) {
  const scope = { crawl, filters: unfilteredIssues(), pages: await auditedPagesView(db, crawl) };
  const items = await catalogItems(db, scope);
  const summary = await issueSummary(db, scope);
  const snippets = await referenceSnippets(db, scope);
  return { items, summary, snippets };
}

async function catalogStamp(db: Database, crawl: Crawl) {
  const row = await db
    .selectFrom('site_issue_catalogs')
    .select('updated_at')
    .where('workspace_id', '=', crawl.workspace_id)
    .where('crawl_id', '=', crawl.id)
    .executeTakeFirst();
  return row?.updated_at ?? null;
}

export type PreparedIssueCatalog = Awaited<ReturnType<typeof prepareIssueCatalog>>;

export async function prepareIssueCatalog(db: Database, crawl: Crawl) {
  const stamp = await catalogStamp(db, crawl);
  return { stamp, ...(await computeIssueCatalog(db, crawl)) };
}

export async function landIssueCatalog(
  db: Database,
  crawl: Crawl,
  { stamp, items, summary, snippets }: PreparedIssueCatalog,
) {
  const now = new Date();
  await db
    .insertInto('site_issue_catalogs')
    .values({
      workspace_id: crawl.workspace_id,
      project_id: crawl.project_id,
      crawl_id: crawl.id,
      items: JSON.stringify(items),
      summary: JSON.stringify(summary),
      reference_snippets: JSON.stringify(snippets),
      analyzer_version: crawl.analyzer_version,
      rule_catalog_version: crawl.rule_catalog_version,
      created_at: now,
      updated_at: now,
    })
    .onConflict((conflict) =>
      conflict
        .column('crawl_id')
        .doUpdateSet((eb) => ({
          items: eb.ref('excluded.items'),
          summary: eb.ref('excluded.summary'),
          reference_snippets: eb.ref('excluded.reference_snippets'),
          analyzer_version: eb.ref('excluded.analyzer_version'),
          rule_catalog_version: eb.ref('excluded.rule_catalog_version'),
          updated_at: eb.ref('excluded.updated_at'),
        }))
        .where(
          sql<boolean>`site_issue_catalogs.updated_at is not distinct from ${stamp}::timestamptz`,
        ),
    )
    .execute();
}

export async function persistIssueCatalog(db: Database, crawl: Crawl): Promise<void> {
  await landIssueCatalog(db, crawl, await prepareIssueCatalog(db, crawl));
  await persistPageFacts(db, crawl);
}

export async function publishRunningIssues(db: Database, crawl: Crawl) {
  const catalog = await prepareIssueCatalog(db, crawl);
  await db.transaction().execute(async (trx) => {
    const locked = await trx
      .selectFrom('site_crawls')
      .select('status')
      .where('workspace_id', '=', crawl.workspace_id)
      .where('id', '=', crawl.id)
      .forNoKeyUpdate()
      .executeTakeFirst();
    if (locked && isActiveCrawl(locked.status)) await landIssueCatalog(trx, crawl, catalog);
  });
}

export async function persistPageFacts(db: Database, crawl: Crawl): Promise<void> {
  await sql`
    with facts as (
      -- Each source is a set keyed by page and merged by one GROUP BY, so the cost stays linear
      -- in the crawl before its statistics arrive.
      select f.site_url_id, (array_agg(f.analysis_id) filter (where f.source = 0))[1] as analysis_id,
        max(f.status) as status, coalesce(sum(f.issues), 0)::int as issues,
        max(f.run) as run, max(f.total) as total, bool_or(f.robots) as robots,
        bool_or(f.observed) as observed,
        max(f.inbound) as inbound, max(f.main_inbound) as main_inbound
      from (
        select 0 as source, a.site_url_id, a.id as analysis_id, a.status::text, null::bigint as issues,
          ${aeoChecksSql('a.readiness_dimensions', 'determinate_points')} as run,
          ${aeoChecksSql('a.readiness_dimensions', 'expected_points')} as total,
          coalesce((
            select (x.acquisition_options ->> 'robots_excluded')::boolean from site_fetch_artifacts x
            where x.workspace_id = a.workspace_id and x.crawl_id = a.crawl_id and x.id = a.artifact_id
          ), false) as robots, exists (
            select 1 from site_url_observations o
            where o.workspace_id = a.workspace_id and o.site_url_id = a.site_url_id
              and o.crawl_id = any(${inventoryCrawlIds(crawl)}::uuid[])
          ) as observed, null::int as inbound, null::int as main_inbound
        from site_page_analyses a
        where a.workspace_id = ${crawl.workspace_id} and a.crawl_id = ${crawl.id} and a.is_current
        union all
        select 1, i.site_url_id, null, null, count(*), null, null, null, null, null, null
        from site_issues i
        where i.workspace_id = ${crawl.workspace_id} and i.crawl_id = ${crawl.id} and i.is_current
          and not ${siteLevelRuleOf('i')}
        group by i.site_url_id
        union all
        select 2, l.site_url_id, null, null, null, null, null, null, null, l.inbound_count,
          l.main_content_inbound_count
        from (${linkSetSql(crawl)}) l
      ) f
      group by f.site_url_id having bool_or(f.source = 0)
    ), linked as (
      select exists(select 1 from (${linkSetSql(crawl)} limit 1) l) as done
    )
    update site_issue_catalogs c set page_facts_at = c.updated_at,
      page_site_url_ids = p.site_url_ids, page_analysis_ids = p.analysis_ids,
      page_statuses = p.statuses, page_issue_counts = p.issue_counts,
      page_aeo_checks_run = p.runs, page_aeo_checks_total = p.totals,
      page_robots_excluded = p.robots, page_observed = p.observed,
      -- Null until the crawl's link metrics are in, when this is written again.
      page_inbound_counts = case when linked.done then p.inbound end,
      page_main_content_inbound_counts = case when linked.done then p.main_inbound end
    from (
      select array_agg(site_url_id order by site_url_id) as site_url_ids,
        array_agg(analysis_id order by site_url_id) as analysis_ids,
        array_agg(status order by site_url_id) as statuses,
        array_agg(issues order by site_url_id) as issue_counts,
        array_agg(run order by site_url_id) as runs, array_agg(total order by site_url_id) as totals,
        array_agg(robots order by site_url_id) as robots,
        array_agg(observed order by site_url_id) as observed,
        array_agg(inbound order by site_url_id) as inbound,
        array_agg(main_inbound order by site_url_id) as main_inbound
      from facts
    ) p, linked,
      -- A newer catalog written while this waits keeps the page facts it brought.
      (select updated_at from site_issue_catalogs where crawl_id = ${crawl.id}) seen
    where c.workspace_id = ${crawl.workspace_id} and c.crawl_id = ${crawl.id}
      and c.updated_at = seen.updated_at`.execute(db);
}
