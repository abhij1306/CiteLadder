import { sql } from 'kysely';

import { isTerminal, type Crawl } from './crawl.ts';

export const aeoChecksSql = (
  dimensions: string,
  points: 'determinate_points' | 'expected_points',
) =>
  sql<number>`(select coalesce(sum((x ->> ${points})::numeric), 0)::int
    from jsonb_array_elements(case when jsonb_typeof(${sql.ref(dimensions)}) = 'array'
      then ${sql.ref(dimensions)} else '[]'::jsonb end) x
    where x ->> 'dimension_applicability' = 'applicable')`;

export function linkSetSql(crawl: Crawl, onePage = sql``) {
  return sql`-- The formula the crawl's own link-metrics run wrote, not today's configuration.
    select distinct on (l.site_url_id) l.site_url_id, l.inbound_count,
      l.main_content_inbound_count
    from site_page_link_metrics l
    where l.workspace_id = ${crawl.workspace_id} and l.project_id = ${crawl.project_id}
      and l.crawl_id = ${crawl.id} and l.extractor_version = ${crawl.extractor_version} ${onePage}
    order by l.site_url_id, l.created_at, l.formula_version`;
}

export function pageFactsSql(crawl: Crawl) {
  return sql`select f.*, c.page_inbound_counts is not null as linked
    from site_issue_catalogs c cross join lateral unnest(
      c.page_site_url_ids, c.page_analysis_ids, c.page_statuses, c.page_issue_counts,
      c.page_aeo_checks_run, c.page_aeo_checks_total, c.page_robots_excluded, c.page_observed,
      c.page_inbound_counts, c.page_main_content_inbound_counts
    ) as f(site_url_id, analysis_id, status, issue_count, aeo_checks_run, aeo_checks_total,
      robots_excluded, observed, inbound_count, main_content_inbound_count)
    where ${isTerminal(crawl)} and c.workspace_id = ${crawl.workspace_id}
      and c.crawl_id = ${crawl.id} and c.page_facts_at = c.updated_at`;
}
