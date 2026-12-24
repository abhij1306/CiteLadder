import { sql, type RawBuilder } from 'kysely';
import type { Database } from '../db/database.ts';
import type { CrawlScope } from '../crawl-logs/state.ts';
import { withReportingTimezone } from '../crawl-logs/reads.ts';
import { crawlers } from '../config/crawlers.ts';
import { crawlLogs } from '../config/crawl-logs.ts';
import { ApiError } from '../errors.ts';
import { requestLife } from '../http/request-life.ts';
import { assertExportBound } from '../http/table-export.ts';
import { currentSiteCrawl, pageAuditsSql } from '../site-health/reads/crawl.ts';
import { leadingPages } from './leading-pages.ts';
import { pageOrder, signalColumn } from './page-order.ts';
import {
  issuesOfAnalysis,
  pageRows,
  pageSources,
  pathFilter,
  revenueSum,
  withPaths,
  type PageOptions,
  type PageRead,
  type PageSources,
  type SiteCrawl,
} from './page-sources.ts';

export type JoinedPage = {
  url_hash: string;
  canonical_url: string;
  display_path: string;
  folder: string;
  resource_class: string;
  requests: number | null;
  verified_requests: number | null;
  ai_requests: number | null;
  verified_errors: unknown;
  errors_4xx: number | null;
  errors_5xx: number | null;
  last_crawl: string | null;
  sessions: number | null;
  key_events: number | null;
  purchase_revenue: number | null;
  analytics_quality: unknown;
  crawl_timezones: unknown;
  referral_timezones: unknown;
  citations: number | null;
  findings: number | null;
  clicks: number | null;
  impressions: number | null;
  position: number | null;
  organic_sessions: number | null;
  crawl_ids: unknown;
  landing_ids: unknown;
  citation_ids: unknown;
  audit_ids: unknown;
};
function pageStatement(db: Database, read: PageRead) {
  const { options } = read;
  const { filtered, enrich } = pageSelection(db, read);
  const { column, rank, after, by } = pageOrder(options);
  const value = rank(sql.ref(column));
  const paths = pathFilter(options);
  const rows = paths ? sql`select * from (${withPaths(filtered)}) x where ${paths}` : filtered;
  const page = sql`select * from (${rows}) f where ${after(value)} ${by(value)}
    limit ${options.dataset_limit ?? pageRows(options)}`;
  return sql<JoinedPage>`select * from (${enrich(paths ? page : withPaths(page))}) e ${by(value)}`;
}
export function pageDataset(db: Database, scope: CrawlScope, input: PageOptions = {}) {
  const read = (at: Database) => pagesAtOneMoment(at, scope, input);
  return db.isTransaction
    ? read(db)
    : db
        .transaction()
        .setIsolationLevel('repeatable read')
        .setAccessMode('read only')
        .execute(read);
}
async function pagesAtOneMoment(db: Database, scope: CrawlScope, input: PageOptions) {
  const options = await withReportingTimezone(db, scope, input);
  const crawl = await currentSiteCrawl(db, scope.workspaceId, scope.projectId);
  const read = async (selected: PageOptions) =>
    (await pageStatement(db, { scope, crawl, options: selected }).execute(db)).rows;
  const url_hashes = await leadingPages(db, { scope, crawl, options });
  if (url_hashes) {
    const rows = await read({ ...options, url_hashes });
    if (rows.length === url_hashes.length) return { rows, crawl };
  }
  return { rows: await read(options), crawl };
}
export async function pageDatasetBatches(
  db: Database,
  scope: CrawlScope,
  {
    options,
    each,
  }: {
    options: PageOptions;
    each: (batch: { rows: JoinedPage[]; crawl: SiteCrawl }) => void;
  },
) {
  const max = crawlLogs.max_export_rows,
    size = sql.raw(String(crawlLogs.export_batch_rows));
  const crawl = await currentSiteCrawl(db, scope.workspaceId, scope.projectId);
  const statement = pageStatement(db, {
    scope,
    crawl,
    options: { ...(await withReportingTimezone(db, scope, options)), dataset_limit: max + 1 },
  });
  await db
    .transaction()
    .setAccessMode('read only')
    .execute(async (trx) => {
      await sql`select set_config('cursor_tuple_fraction','1',true)`.execute(trx);
      await sql`declare exported_pages no scroll cursor for ${statement}`.execute(trx);
      for (let total = 0; ;) {
        if (requestLife()?.closed().aborted) throw new ApiError(503, 'The export was cancelled');
        const { rows } = await sql<JoinedPage>`fetch ${size} from exported_pages`.execute(trx); // NOSONAR
        total += rows.length;
        assertExportBound(total, max);
        if (!rows.length) return;
        each({ rows, crawl });
      }
    });
}
function pageFindings({ scope, crawl, options }: PageRead, sources: PageSources) {
  const shown = sql`select p.url_hash,sum(n.findings)::integer as findings from p
      cross join lateral (select u.id,u.workspace_id from site_urls u
        where u.project_id=${scope.projectId}::uuid and u.url_hash=p.url_hash offset 0) u
      cross join lateral (${crawl ? pageAuditsSql(crawl, sql.ref('u.id')) : sql`select null::uuid as analysis_id where false`}) v
      cross join lateral (select a.* from site_page_analyses a where a.id=v.analysis_id offset 0) a
      cross join lateral (select count(i.id) as findings from (select 1) one ${issuesOfAnalysis}) n
      where u.workspace_id=${scope.workspaceId}::uuid and a.workspace_id=${scope.workspaceId}::uuid
        and a.project_id=${scope.projectId}::uuid
      group by p.url_hash`;
  if (options.sort !== 'findings_desc' && options.signal !== 'findings')
    return { shown, cte: sql``, column: sql``, join: sql`` };
  return {
    shown: null,
    cte: sql`finding as (${sources.findings}),`,
    column: sql`f.findings,`,
    join: sql`left join finding f using(url_hash)`,
  };
}
function rowDetail(input: {
  options: PageOptions;
  findings: ReturnType<typeof pageFindings>;
  sources: PageSources;
  ids: (aggregate: RawBuilder<unknown>) => RawBuilder<unknown>;
}) {
  const { options, findings, sources, ids } = input;
  const shown = sql`url_hash in (select url_hash from p)`;
  const rollups = options.provenance
    ? sql`left join (select url_hash,jsonb_agg(id) as ids from ${sources.bot} and ${shown} group by url_hash) b using(url_hash)
      left join (select url_hash,jsonb_agg(id) as ids from ${sources.landing} and ${shown} group by url_hash) l using(url_hash)`
    : sql``;
  const shownFindings = findings.shown
    ? sql`,f.findings from p left join (${findings.shown}) f using(url_hash)`
    : sql` from p`;
  const crawlIds = ids(sql`b.ids`);
  const landingIds = ids(sql`l.ids`);
  return (rows: RawBuilder<unknown>) => sql`with p as materialized (${rows})
    select p.*,${crawlIds} as crawl_ids,${landingIds} as landing_ids${shownFindings} ${rollups}`;
}
function pageSelection(db: Database, read: PageRead) {
  const { options } = read;
  const sources = pageSources(db, read);
  const ids = (aggregate: RawBuilder<unknown>) =>
    options.provenance ? aggregate : sql`null::jsonb`;
  const citationIds = ids(sql`jsonb_agg(c.id order by r.audit_id,c.n)`),
    auditIds = ids(sql`jsonb_agg(distinct r.audit_id)`);
  const conditions = [sql`canonical_url is not null`];
  if (options.url_hash) conditions.push(sql`url_hash=${options.url_hash}`);
  if (options.url_hashes) conditions.push(sql`url_hash=any(${options.url_hashes}::text[])`);
  const signal = signalColumn(options.signal);
  if (signal) conditions.push(sql`${sql.ref(signal)}>0`);
  const findings = pageFindings(read, sources);
  const enrich = rowDetail({ options, findings, sources, ids });
  const matching = sql.join(conditions, sql` and `);
  const filtered = sql`with
    bot as (select url_hash,min(canonical_url) as canonical_url,min(display_path) as display_path,min(folder) as folder,min(resource_class) as resource_class,sum(requests)::integer as requests,
      sum(requests) filter(where verification='verified' and bot_id in (select value from jsonb_array_elements_text(${JSON.stringify(aiBots())}::jsonb)))::integer as verified_requests,
      sum(requests) filter(where bot_id in (select value from jsonb_array_elements_text(${JSON.stringify(aiBots(true))}::jsonb)))::integer as ai_requests,
      sum(requests) filter(where status_code between 400 and 499)::integer as errors_4xx,
      sum(requests) filter(where status_code>=500)::integer as errors_5xx,
      to_char(max(last_seen_at) at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as last_crawl,
      jsonb_agg(distinct reporting_timezone) as crawl_timezones
      from ${sources.bot} group by url_hash),
    errors as (select url_hash,jsonb_object_agg(status_code,n) as verified_errors from
      (select url_hash,status_code,sum(requests)::integer n from ${sources.botErrors} group by url_hash,status_code) e group by url_hash),
    landing_flags as (select url_hash,jsonb_agg(distinct flag) as analytics_quality
      from ai_referral_landing_daily,jsonb_array_elements_text(analytics_quality) flag where ${sources.days} group by url_hash),
    landing as (select url_hash,min(canonical_url) as canonical_url,min(display_path) as display_path,min(folder) as folder,min(resource_class) as resource_class,sum(sessions)::integer as sessions,sum(key_events) as key_events,
      ${revenueSum} as purchase_revenue,
      jsonb_agg(distinct reporting_timezone) as referral_timezones,
      coalesce(lf.analytics_quality,'[]') as analytics_quality
      from ai_referral_landing_daily l left join landing_flags lf using(url_hash) where ${sources.days} group by url_hash,lf.analytics_quality),
    citation as (select p.url_hash,min(p.canonical_url) as canonical_url,count(*)::integer as citations,${citationIds} as citation_ids,${auditIds} as audit_ids
      from ${sources.citations} group by p.url_hash),
    inventory as (select u.url_hash,u.normalized_url as canonical_url from ${sources.inventory}),
    ${findings.cte}
    search as (select url_hash,min(canonical_url) as canonical_url,sum(clicks)::integer as clicks,sum(impressions)::integer as impressions,
      case when sum(position_impressions)>0 then sum(position_weighted)/sum(position_impressions) end as position
      from ${sources.search} group by url_hash),
    organic as (select url_hash,min(canonical_url) as canonical_url,sum(sessions)::integer as organic_sessions
      from ${sources.organic} group by url_hash),
    keys as (select url_hash from bot union select url_hash from landing union select url_hash from citation union select url_hash from inventory
      union select url_hash from search union select url_hash from organic)
    ,joined as (select k.url_hash,coalesce(l.canonical_url,i.canonical_url,c.canonical_url,b.canonical_url,s.canonical_url,o.canonical_url) as canonical_url,
      coalesce(b.display_path,l.display_path) as stored_display_path,coalesce(b.folder,l.folder) as stored_folder,coalesce(b.resource_class,l.resource_class) as stored_resource_class,
      b.requests,b.verified_requests,b.ai_requests,b.errors_4xx,b.errors_5xx,b.last_crawl,b.crawl_timezones,
      l.sessions,l.key_events,l.purchase_revenue,l.analytics_quality,l.referral_timezones,c.citations,c.citation_ids,c.audit_ids,${findings.column}e.verified_errors,
      s.clicks,s.impressions,s.position,o.organic_sessions
    from keys k left join bot b using(url_hash) left join landing l using(url_hash) left join citation c using(url_hash)
      left join inventory i using(url_hash) ${findings.join} left join errors e using(url_hash)
      left join search s using(url_hash) left join organic o using(url_hash))
    select * from joined where ${matching}`;
  return { filtered, enrich };
}
export function aiBots(includeTraining = false) {
  return crawlers.bots
    .filter(
      (b) =>
        b.purpose === 'ai_search' ||
        b.purpose === 'ai_user_fetch' ||
        (includeTraining && b.purpose === 'ai_training'),
    )
    .map((b) => b.bot_id);
}
