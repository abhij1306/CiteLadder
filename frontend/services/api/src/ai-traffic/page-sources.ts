import { sql, type RawBuilder } from 'kysely';
import { crawlers } from '../config/crawlers.ts';
import { crawlLogs } from '../config/crawl-logs.ts';
import { eachDay } from '../calendar-days.ts';
import type { Database } from '../db/database.ts';
import type { CrawlScope } from '../crawl-logs/state.ts';
import {
  crawlWindow,
  verificationFilter,
  windowBounds,
  type CrawlReadOptions,
} from '../crawl-logs/reads.ts';
import { shownIssueFilter } from '../site-health/reads/shown-issues.ts';
import {
  inventoryCrawlIds,
  pageAuditsSql,
  type currentSiteCrawl,
} from '../site-health/reads/crawl.ts';
import { citationRuns } from './citation-runs.ts';

export type PageOptions = CrawlReadOptions & {
  sort?: string | null;
  signal?: string | null;
  url_hash?: string;
  url_hashes?: string[];
  pattern?: string | null;
  after?: string[];
  dataset_limit?: number;
  provenance?: boolean;
};
export type SiteCrawl = Awaited<ReturnType<typeof currentSiteCrawl>>;

export type PageRead = { scope: CrawlScope; crawl: SiteCrawl; options: PageOptions };
export const pageRows = (options: PageOptions) =>
  (options.limit ?? crawlLogs.default_page_size) + 1;

export const issuesOfAnalysis = sql`left join site_issues i on i.workspace_id=a.workspace_id and i.project_id=a.project_id
        and ${shownIssueFilter('i', 'a')}`;

export function pageSources(db: Database, { scope, crawl, options }: PageRead) {
  const w = crawlWindow(options);
  const owned = sql`workspace_id=${scope.workspaceId}::uuid and project_id=${scope.projectId}::uuid`;
  const hashes = options.url_hash ? [options.url_hash] : options.url_hashes;
  const only = (column: string) =>
    hashes ? sql`${sql.ref(column)}=any(${hashes}::text[])` : sql`true`;
  const reported = hashes
    ? sql`reporting_date=any(${eachDay(w.start, w.end)}::date[])`
    : sql`reporting_date between ${w.start}::date and ${w.end}::date`;
  const days = sql`${owned} and ${reported} and ${only('url_hash')}`;
  const botFilter = options.bot_id ? sql`bot_id=${options.bot_id}` : sql`true`;
  const verification = verificationFilter(options.verification);
  const runs = citationRuns(db, scope, windowBounds(w, options)).select('m.owned_citation_pages');
  const daily = (table: string): RawBuilder<unknown> => sql`${sql.table(table)} where ${days}`;
  return {
    bot: sql`${daily('bot_activity_daily')} and identity='exact' and url_hash is not null
      and verification=any(${verification}::text[]) and ${botFilter}`,
    botErrors: sql`${daily('bot_activity_daily')} and identity='exact' and verification='verified'
      and status_code>=400 and ${botFilter}`,
    days,
    landing: daily('ai_referral_landing_daily'),
    search: daily('search_console_page_daily'),
    clicked: sql`${daily('search_console_page_daily')} and clicks>0`,
    organic: daily('organic_landing_daily'),
    citations: sql`(${runs}) r cross join lateral jsonb_to_recordset(r.owned_citation_pages) as p(url_hash text,canonical_url text,citation_ids jsonb)
        cross join lateral jsonb_array_elements_text(p.citation_ids) with ordinality as c(id,n)`,
    inventory: sql`site_urls u
      where u.workspace_id=${scope.workspaceId}::uuid and u.project_id=${scope.projectId}::uuid and ${only('u.url_hash')}
        and exists (select 1 from site_url_observations o where o.site_url_id=u.id
          and o.workspace_id=u.workspace_id and o.project_id=u.project_id
          and o.crawl_id=any(${crawl ? inventoryCrawlIds(crawl) : []}::uuid[]))`,
    findings: sql`select u.url_hash,count(i.id)::integer as findings from site_page_analyses a join site_urls u
      on u.id=a.site_url_id and u.workspace_id=a.workspace_id and u.project_id=a.project_id ${issuesOfAnalysis}
      where a.workspace_id=${scope.workspaceId}::uuid and a.project_id=${scope.projectId}::uuid
        and ${crawl ? sql`a.id in (select v.analysis_id from (${pageAuditsSql(crawl)}) v)` : sql`false`}
      group by u.url_hash`,
  };
}
export type PageSources = ReturnType<typeof pageSources>;

export const revenueSum = sql`case when bool_and(purchase_revenue is not null) then sum(purchase_revenue) end`;

const and = sql` and `;
const resourceClass = sql`case ${sql.join(
  crawlers.resource_rules.map(
    (rule) =>
      sql`when ${sql.join(
        [
          ...rule.paths.map((p) => sql`u.lower_path=${p.toLowerCase()}`),
          ...rule.extensions.map((e) => sql`right(u.lower_path,${e.length})=${e.toLowerCase()}`),
        ],
        sql` or `,
      )} then ${rule.resource_class}`,
  ),
  sql` `,
)} else 'page' end`;
export const withPaths = (rows: RawBuilder<unknown>) => sql`select r.*,
    coalesce(r.stored_display_path,u.path) as display_path,
    coalesce(r.stored_folder,
      '/'||array_to_string((string_to_array(trim(both '/' from u.path),'/'))[1:${crawlLogs.folder_depth}],'/')) as folder,
    coalesce(r.stored_resource_class,${resourceClass}) as resource_class
  from (${rows}) r cross join lateral (select v.path,lower(v.path) as lower_path from
    (select regexp_replace(r.canonical_url,'^https?://[^/]+','') as path offset 0) v) u`;

export function pathFilter({ folder, resource_class }: PageOptions) {
  const conditions = [];
  if (folder) conditions.push(sql`folder=${folder}`);
  if (resource_class) conditions.push(sql`resource_class=${resource_class}`);
  return conditions.length ? sql.join(conditions, and) : null;
}
