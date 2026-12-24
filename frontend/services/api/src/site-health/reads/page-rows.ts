import { pageAnalysisStatusSchema } from '@citeladder/contracts/site-health';
import { sql, type RawBuilder } from 'kysely';

import { policy } from '../../config.ts';
import type { Database } from '../../db/database.ts';
import {
  decodeKeysetCursor,
  encodeKeysetCursor,
  InvalidCursorError,
} from '../../http/keyset-cursor.ts';
import { parseUuid } from '../../http/uuid.ts';
import { failedAs } from '../task-outcome.ts';
import { inventoryCrawlIds, isTerminal, pageAuditsSql, type Crawl } from './crawl.ts';
import { ROW_TASK, ROW_TASK_ORDER } from './crawl-counters.ts';
import {
  pageAnalysisFilters,
  pageFilterSql,
  pageSetDecides,
  pageSetFilterSql,
  type PageRowFilters,
} from './page-filters.ts';
import { inventoryReads } from './inventory-reads.ts';
import { aeoChecksSql, linkSetSql, pageFactsSql } from './page-facts.ts';
import { shownIssueFilter } from './shown-issues.ts';

const PERSISTED = ['completed', 'partially_completed'];
const DUPLICATE = policy.site_health.crawl.exclusions.duplicate;
const BOT_BLOCK_STOPPED =
  policy.site_health.page_analysis.acquisition.error_codes.crawl_bot_blocked;

export const PAGE_SORTS = ['status', 'url', 'inbound', 'main_content_inbound'] as const;
export type PageSort = (typeof PAGE_SORTS)[number] | 'aeo_readiness';

type PageKey = { value: string; id: string };
type PageWindow = { limit: number; after?: PageKey | null };
type SortSpec = { value: RawBuilder<unknown>; kind: 'text' | 'int' | 'score'; descending: boolean };

const UNSCORED = 101;

const SORTS: Record<PageSort, SortSpec> = {
  status: {
    value: sql`(case when k.analysis_state = any(${PERSISTED}::text[]) then '0:' else '1:' end) || k.normalized_url`,
    kind: 'text',
    descending: false,
  },
  url: { value: sql`k.normalized_url`, kind: 'text', descending: false },
  inbound: { value: sql`coalesce(k.inbound_count, 0)`, kind: 'int', descending: true },
  main_content_inbound: {
    value: sql`coalesce(k.main_content_inbound_count, 0)`,
    kind: 'int',
    descending: true,
  },
  aeo_readiness: {
    value: sql`coalesce(a.aeo_readiness_score, ${UNSCORED})::float8`,
    kind: 'score',
    descending: false,
  },
};

export const PAGE_STATUS_FILTERS = [
  ...pageAnalysisStatusSchema.exclude(['failed']).options,
  'error_or_blocked',
] as const;

export type PageRow = {
  site_url_id: string;
  crawl_id: string;
  normalized_url: string;
  display_url: string;
  title: string | null;
  content_type: string | null;
  source: string | null;
  first_seen_at: Date | null;
  last_seen_at: Date | null;
  monitored: boolean;
  analysis_id: string | null;
  analysis_status: string;
  error_code: string;
  page_kind: string | null;
  web_fundamentals_score: number | null;
  web_fundamentals_coverage: number | null;
  web_fundamentals_state: string;
  aeo_readiness_score: number | null;
  aeo_measurement_coverage: number | null;
  aeo_measurement_state: string;
  aeo_measurement_reason: string;
  web_checks_run: number | null;
  web_checks_total: number | null;
  aeo_checks_run: number | null;
  aeo_checks_total: number | null;
  main_content_indexable: boolean | null;
  robots_excluded: boolean;
  finalized_at: Date | null;
  issue_count: number | null;
  inbound_count: number | null;
  main_content_inbound_count: number | null;
  sort_value: string | number;
};

const checksRun = (run: number | null, total: number | null) =>
  run === null || total === null ? null : { run, total };

export const measurementFields = (row: PageRow) => ({
  page_kind: row.page_kind,
  web_fundamentals_score: row.web_fundamentals_score,
  web_fundamentals_coverage: row.web_fundamentals_coverage,
  web_fundamentals_state: row.web_fundamentals_state,
  aeo_readiness_score: row.aeo_readiness_score,
  aeo_measurement_coverage: row.aeo_measurement_coverage,
  aeo_measurement_state: row.aeo_measurement_state,
  aeo_measurement_reason: row.aeo_measurement_reason,
  web_fundamentals_checks: checksRun(row.web_checks_run, row.web_checks_total),
  aeo_readiness_checks: checksRun(row.aeo_checks_run, row.aeo_checks_total),
  main_content_indexable: row.main_content_indexable,
  robots_excluded: row.robots_excluded,
  last_audited: row.finalized_at?.toISOString() ?? null,
  issue_count: row.issue_count,
});

function statusFilter(status: string | null | undefined) {
  if (!status) return sql``;
  if (status === 'error_or_blocked') return sql`and analysis_status in ('error', 'blocked')`;
  return sql`and analysis_status = ${status}`;
}

function keysetSql(spec: SortSpec, after: PageKey | null | undefined) {
  if (!after) return sql``;
  const value = {
    int: () => sql`${Number(after.value)}::int`,
    score: () => sql`${Number(after.value)}::float8`,
    text: () => sql`${after.value}::text`,
  }[spec.kind]();
  return spec.descending
    ? sql`and (sort_value, site_url_id) < (${value}, ${after.id}::uuid)`
    : sql`and (sort_value, site_url_id) > (${value}, ${after.id}::uuid)`;
}

type Window = 'url' | 'status' | null;

function windowOf(sort: PageSort, filters: PageRowFilters): Window {
  return pageSetDecides(filters) && (sort === 'url' || sort === 'status') ? sort : null;
}

type PageSelect = (condition: RawBuilder<unknown>) => RawBuilder<unknown>;

const urlOrder = ({ limit, after }: PageWindow) => {
  const key = sql`u.normalized_url, u.id`;
  const resumed = after ? sql`and (${key}) > (${after.value}::text, ${after.id}::uuid)` : sql``;
  return sql`${resumed} order by ${key} limit ${limit + 1}`;
};

const analysedFillWindow = (crawl: Crawl, limit: number) =>
  crawl.analyzed_url_count ** 2 > limit * crawl.discovered_url_count;

function statusWindowSql(
  crawl: Crawl,
  select: PageSelect,
  { filters, limit, after }: PageWindow & { filters: PageRowFilters },
) {
  const analysed = sql`select site_url_id from latest where status = any(${PERSISTED}::text[])`;
  const inRest = after?.value.startsWith('1:') ?? false;
  const resumed = after ? { value: after.value.slice(2), id: after.id } : null;
  const inOrder = (resumes: boolean) => urlOrder({ limit, after: resumes ? resumed : null });
  const walks = !filters.query && analysedFillWindow(crawl, limit);
  const analysedRows = select(
    walks
      ? sql`and (u.id in (${analysed})) is true ${inOrder(true)}`
      : sql`and u.id = any(array(${analysed})) ${inOrder(true)}`,
  );
  const otherRows = select(sql`and u.id not in (${analysed}) ${inOrder(inRest)}`);
  if (inRest) return otherRows;
  return sql`select * from (
      with analysed as materialized (${analysedRows})
      select * from analysed
      union all
      (select * from (${otherRows}) other
        where (select count(*) from analysed) <= ${limit})
    ) windowed_pages`;
}

function pageWindowSql(
  crawl: Crawl,
  window: Window,
  { select, bounds }: { select: PageSelect; bounds: PageWindow & { filters: PageRowFilters } },
) {
  switch (window) {
    case null:
      return select(sql``);
    case 'url':
      return select(urlOrder(bounds));
    case 'status':
      return statusWindowSql(crawl, select, bounds);
    default:
      return window satisfies never;
  }
}

const NO_TASKS = sql`select null::uuid as site_url_id, null::text as status, null::text as error_code
  where false`;
const NO_LINKS = sql`select null::uuid as site_url_id, null::int as inbound_count,
  null::int as main_content_inbound_count where false`;

function taskSetSql(crawl: Crawl, onePage: RawBuilder<unknown>) {
  return sql`select distinct on (t.site_url_id) t.site_url_id, t.status, t.error_code
    from site_crawl_tasks t
    where t.workspace_id = ${crawl.workspace_id} and t.crawl_id = ${crawl.id}
      and t.site_url_id is not null and ${ROW_TASK} ${onePage}
    order by t.site_url_id, ${ROW_TASK_ORDER}, t.created_at desc`;
}

type StatusRefs = { analysis: string; task: 't' | 'k'; disposition: string };

function statusColumnsSql(refs: StatusRefs, unmonitoredStatus: string) {
  const analysis = sql.ref(refs.analysis);
  const status = sql.ref(`${refs.task}.status`);
  const error = sql.ref(`${refs.task}.error_code`);
  const disposition = sql.ref(refs.disposition);
  return sql`case
      when ${analysis} = any(${PERSISTED}::text[]) then ${analysis}
      when ${status} is null then
        case when k.monitored then ${unmonitoredStatus} else 'not_selected' end
      when ${status} = 'cancelled' and ${error} = ${BOT_BLOCK_STOPPED} then 'not_measured'
      when ${status} = 'cancelled' then 'cancelled'
      -- Finalization retired the analysis of a canonical alias: settled, never pending.
      when ${status} = 'succeeded' and ${disposition} = ${DUPLICATE} then 'not_measured'
      when ${status} = 'failed' then
        case when ${failedAs(refs.task, ['blocked', 'excluded'])} then 'blocked' else 'error' end
      when ${status} in ('running', 'leased') then 'running'
      else 'pending'
    end as analysis_status,
    case
      when ${analysis} = any(${PERSISTED}::text[]) then ''
      when ${status} in ('cancelled', 'failed') then coalesce(${error}, '')
      when ${status} = 'succeeded' and ${disposition} = ${DUPLICATE} then ${disposition}
      else ''
    end as error_code`;
}

function pageSet(crawl: Crawl, scope: { trackedOnly: boolean; windowed: boolean }) {
  const active = sql`m.workspace_id = ${crawl.workspace_id} and m.project_id = ${crawl.project_id}
    and m.active`;
  if (scope.trackedOnly)
    return sql`from monitored_site_urls m join site_urls u on ${active} and m.site_url_id = u.id`;
  if (!scope.windowed)
    return sql`from site_urls u left join monitored_site_urls m on ${active}
      and m.site_url_id = u.id`;
  return sql`from site_urls u cross join lateral (
      -- One read of the tracked pages, not a probe for every page the window walks.
      select case when u.id in (select m.site_url_id from monitored_site_urls m where ${active})
        then u.id end as site_url_id
    ) m`;
}

type OnePage = (column: string) => RawBuilder<unknown>;

function statusDecision(
  crawl: Crawl,
  filters: PageRowFilters,
  scope: { onePage: OnePage; unmonitoredStatus: string },
) {
  const persisted = filters.status ? PERSISTED.includes(filters.status) : false;
  const analysed = persisted ? sql`and k.analysis_state = ${filters.status}` : sql``;
  if (!filters.status || persisted)
    return {
      tasks: NO_TASKS,
      analysed,
      columns: sql``,
      where: sql``,
      disposition: sql`null::text`,
    };
  const refs = {
    analysis: 'k.analysis_state',
    task: 'k',
    disposition: 'k.disposition_reason',
  } as const;
  return {
    tasks: taskSetSql(crawl, scope.onePage('t.site_url_id')),
    analysed,
    columns: sql`${statusColumnsSql(refs, scope.unmonitoredStatus)},`,
    where: statusFilter(filters.status),
    disposition: sql`u.disposition_reason`,
  };
}

function observedSql(crawl: Crawl, windowed: boolean, onePage: OnePage) {
  const lineage = inventoryCrawlIds(crawl);
  if (windowed)
    return {
      observedPage: sql`and (u.id in (select site_url_id from stored_facts where observed)
        or exists (
          select 1 from site_url_observations o
          where o.site_url_id = u.id and o.crawl_id = any(${lineage}::uuid[])))`,
      observed: sql`select null::uuid as site_url_id where false`,
      merged: sql``,
    };
  return {
    observedPage: sql``,
    observed: sql`select o.site_url_id from site_url_observations o
      where o.workspace_id = ${crawl.workspace_id} and o.crawl_id = any(${lineage}::uuid[])
        ${onePage('o.site_url_id')}`,
    merged: sql`and bool_or(f.source = 4)`,
  };
}

const measuredSql = (crawl: Crawl, { filters, sort }: Pick<PageRead, 'filters' | 'sort'>) =>
  pageAnalysisFilters(filters) || SORTS[sort].kind === 'score'
    ? sql`left join site_page_analyses a
        on a.workspace_id = ${crawl.workspace_id} and a.id = k.analysis_id`
    : sql``;

type PageRead = PageWindow & { filters: PageRowFilters; sort: PageSort };

const unmonitoredStatusOf = (crawl: Crawl) => (isTerminal(crawl) ? 'not_measured' : 'pending');

function windowedPagesSql(crawl: Crawl, options: PageRead) {
  const { filters, sort, limit, after } = options;
  const spec = SORTS[sort];
  const keyset = keysetSql(spec, after);
  const direction = sql.raw(spec.descending ? 'desc' : 'asc');
  const onePage = (column: string) =>
    filters.siteUrlId ? sql`and ${sql.ref(column)} = ${filters.siteUrlId}::uuid` : sql``;
  const unmonitoredStatus = unmonitoredStatusOf(crawl);
  const status = statusDecision(crawl, filters, { onePage, unmonitoredStatus });
  const links = spec.kind === 'int' ? linkSetSql(crawl, onePage('l.site_url_id')) : NO_LINKS;
  const page = filters.siteUrlId ? sql`${filters.siteUrlId}::uuid` : undefined;
  const window = windowOf(sort, filters);
  const { observedPage, observed, merged } = observedSql(crawl, window !== null, onePage);
  const pageSelect: PageSelect = (condition) => sql`
      -- URL order reads these columns from the keyset index alone; the project is the crawl's,
      -- and the final read checks the workspace on the rows it shows.
      select u.id as site_url_id, m.site_url_id is not null as monitored, u.normalized_url,
        ${status.disposition} as disposition_reason
      ${pageSet(crawl, { trackedOnly: filters.monitored === true, windowed: window !== null })}
      where u.project_id = ${crawl.project_id}
        ${pageSetFilterSql(filters)} ${observedPage} ${condition}`;
  const facts = page ? undefined : sql`stored_facts`;
  return sql`with stored_facts as materialized (${pageFactsSql(crawl)}), latest as materialized (
      -- The page's latest audit as the crawl shows it (SH-B9).
      ${pageAuditsSql(crawl, page, facts)}
    ),
    -- Only a status the analysis cannot decide reads every page's task, and only a link sort
    -- every page's link metrics; the window reads both for its own rows.
    tasks as materialized (${status.tasks}), links as materialized (${links}),
    -- A URL window checks each page it walks; any other read merges the observed pages as a set.
    observed as materialized (${observed}), pages as materialized (
      -- URL and status order with only page-level filters window here, so the merge reads
      -- only those pages; status order is the analysed pages, then every other page.
      ${pageWindowSql(crawl, window, { select: pageSelect, bounds: options })}
    ), merged as (
      -- Each source is a set keyed by page, merged by one GROUP BY: linear in pages whatever
      -- the planner estimates, where joining the sets picked nested loops over every page
      -- when a new crawl was estimated at one row.
      select f.site_url_id, bool_or(f.monitored) as monitored,
        -- Only the page set's row carries the URL's columns.
        max(f.normalized_url) as normalized_url, max(f.disposition_reason) as disposition_reason,
        (array_agg(f.analysis_id) filter (where f.source = 1))[1] as analysis_id,
        (array_agg(f.analysis_state) filter (where f.source = 1))[1] as analysis_state,
        -- The crawl's row task for the page.
        (array_agg(f.status) filter (where f.source = 2))[1] as status,
        (array_agg(f.error_code) filter (where f.source = 2))[1] as error_code,
        (array_agg(f.inbound_count) filter (where f.source = 3))[1] as inbound_count,
        (array_agg(f.main_content_inbound_count) filter (where f.source = 3))[1]
          as main_content_inbound_count
      from (
        select site_url_id, 0 as source, monitored, normalized_url, disposition_reason,
          null::uuid as analysis_id, null::text as analysis_state, null::text as status,
          null::text as error_code, null::int as inbound_count,
          null::int as main_content_inbound_count
        from pages
        union all select site_url_id, 1, false, null, null, analysis_id, status, null, null,
          null, null
        from latest
        union all select site_url_id, 2, false, null, null, null, null, status, error_code,
          null, null
        from tasks
        union all select site_url_id, 3, false, null, null, null, null, null, null,
          inbound_count, main_content_inbound_count
        from links
        union all select site_url_id, 4, false, null, null, null, null, null, null, null, null
        from observed
      ) f
      group by f.site_url_id
      having bool_or(f.source = 0) ${merged}
    ), keyed as (
      -- Only the columns the filters and the sort decide on; the window reads the rest.
      select k.site_url_id, k.normalized_url, k.monitored, k.analysis_id,
        ${status.columns}
        ${spec.value} as sort_value
      from merged k ${measuredSql(crawl, options)}
      where true ${status.analysed} ${pageFilterSql(filters, shownIssueFilter('i', 'a'))}
    ), windowed as (
      select * from keyed
      where true ${status.where} ${keyset}
      order by sort_value ${direction}, site_url_id ${direction}
      limit ${limit + 1}
    )`;
}

function boundedRead<T>(crawl: Crawl, options: PageRead, read: () => Promise<T>) {
  const { siteUrlId, query } = options.filters;
  if (siteUrlId || (!query && windowOf(options.sort, options.filters))) return read();
  return inventoryReads.run(crawl.workspace_id, read);
}

function windowUrlSql(crawl: Crawl, limit: number) {
  if (limit >= policy.site_health.reads.pages_export_page_size)
    return sql`
      -- The id alone: a new project counts as one row until the statistics know it, and any index
      -- of the project would then be read whole for every exported page.
      select * from site_urls p where p.id = k.site_url_id offset 0`;
  return sql`
      -- The range matches one id and keeps the plan on the keyset index the window has just read.
      select * from site_urls p where p.project_id = ${crawl.project_id}
        and p.normalized_url = k.normalized_url
        and p.id >= k.site_url_id and p.id <= k.site_url_id offset 0`;
}

export async function pagesExceed(
  db: Database,
  crawl: Crawl,
  { filters, max }: { filters: PageRowFilters; max: number },
): Promise<boolean> {
  const options = { filters, sort: 'url', limit: max } as const;
  const { rows } = await boundedRead(crawl, options, () =>
    sql<{ count: number }>`${windowedPagesSql(crawl, options)}
      select count(*)::int as count from windowed`.execute(db),
  );
  return (rows[0]?.count ?? 0) > max;
}

export async function pageRows(db: Database, crawl: Crawl, options: PageRead): Promise<PageRow[]> {
  const lineage = inventoryCrawlIds(crawl);
  const partial = crawl.sample_mode || !crawl.inventory_complete;
  const direction = sql.raw(SORTS[options.sort].descending ? 'desc' : 'asc');
  const duplicate = sql`(k.analysis_id is null and s.error_code = ${DUPLICATE})`;
  const unmeasured = sql`case when ${duplicate} then 'excluded' else 'not_measured' end`;
  const inherited = sql`case when a.crawl_id = ${crawl.id} then a.crawl_id else coalesce((
        select o.crawl_id from site_url_observations o
        where o.workspace_id = u.workspace_id and o.site_url_id = u.id
          and o.crawl_id = any(${lineage}::uuid[])
        order by array_position(${lineage}::uuid[], o.crawl_id) limit 1
      ), ${crawl.id}::uuid) end`;
  const query = sql<PageRow>`
    ${windowedPagesSql(crawl, options)}
    select
      k.site_url_id,
      ${lineage.length > 1 ? inherited : sql`${crawl.id}::uuid`} as crawl_id,
      u.normalized_url,
      coalesce(nullif(u.display_url, ''), u.normalized_url) as display_url,
      nullif(u.latest_title, '') as title,
      nullif(u.latest_content_type, '') as content_type,
      nullif(u.latest_source_kind, '') as source,
      u.first_seen_at,
      u.last_seen_at,
      k.monitored,
      k.analysis_id,
      s.analysis_status,
      s.error_code,
      a.page_kind,
      a.web_fundamentals_score,
      a.web_fundamentals_coverage,
      coalesce(a.web_fundamentals_state, ${unmeasured}) as web_fundamentals_state,
      a.aeo_readiness_score,
      a.aeo_measurement_coverage,
      coalesce(a.aeo_measurement_state, ${unmeasured}) as aeo_measurement_state,
      coalesce(a.aeo_measurement_reason, case when ${duplicate} then s.error_code else '' end)
        as aeo_measurement_reason,
      a.technical_determinate_weight::int as web_checks_run,
      a.technical_expected_weight::int as web_checks_total,
      case when a.id is null then null when k.facts_id is not null then k.aeo_checks_run
        else ${aeoChecksSql('a.readiness_dimensions', 'determinate_points')} end as aeo_checks_run,
      case when a.id is null then null when k.facts_id is not null then k.aeo_checks_total
        else ${aeoChecksSql('a.readiness_dimensions', 'expected_points')} end as aeo_checks_total,
      a.main_content_indexable,
      coalesce(k.robots_excluded, (
        select (f.acquisition_options ->> 'robots_excluded')::boolean
        from site_fetch_artifacts f
        where f.workspace_id = u.workspace_id and f.crawl_id = a.crawl_id and f.id = a.artifact_id
      ), false) as robots_excluded,
      a.finalized_at,
      case when a.id is null then null else coalesce(k.issue_count, (
        select count(*)::int from site_issues i
        where i.workspace_id = u.workspace_id and ${shownIssueFilter('i', 'a')}
      )) end as issue_count,
      case when ${partial} and l.inbound_count = 0 then null else l.inbound_count end
        as inbound_count,
      l.main_content_inbound_count,
      k.sort_value
    from (
      -- A full join reads the stored facts once for the window, whatever the planner estimates.
      select w.*, f.analysis_id as facts_id, f.issue_count, f.aeo_checks_run, f.aeo_checks_total,
        f.robots_excluded, f.inbound_count, f.main_content_inbound_count, f.linked
      from windowed w full join stored_facts f on f.analysis_id = w.analysis_id offset 0
    ) k
    join lateral (${windowUrlSql(crawl, options.limit)}) u on u.workspace_id = ${crawl.workspace_id}
    left join lateral (select * from site_page_analyses p where p.id = k.analysis_id offset 0) a
      on a.workspace_id = u.workspace_id
    -- The wide reads run for the window's rows only.
    left join lateral (${taskSetSql(
      crawl,
      sql`and t.site_url_id = k.site_url_id
        and (a.status = any(${PERSISTED}::text[])) is not true`,
    )}) t on true
    left join lateral (
      select k.inbound_count, k.main_content_inbound_count where k.linked
      union all
      select m.inbound_count, m.main_content_inbound_count
      from (${linkSetSql(crawl, sql`and l.site_url_id = k.site_url_id and k.linked is not true`)}) m
    ) l on true
    cross join lateral (
      select ${statusColumnsSql({ analysis: 'a.status', task: 't', disposition: 'u.disposition_reason' }, unmonitoredStatusOf(crawl))}
    ) s
    where k.site_url_id is not null
    order by k.sort_value ${direction}, k.site_url_id ${direction}`;
  return (await boundedRead(crawl, options, () => query.execute(db))).rows;
}

export function pageWindow(
  rows: PageRow[],
  limit: number,
  scope: string,
  fingerprint: Record<string, unknown>,
) {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  const next =
    rows.length > limit && last
      ? encodeKeysetCursor(scope, fingerprint, [String(last.sort_value), last.site_url_id])
      : null;
  return { items, next };
}

export function pageCursor(
  cursor: string | null,
  scope: string,
  fingerprint: Record<string, unknown>,
  sort: PageSort,
) {
  if (!cursor) return null;
  const [value, raw, ...rest] = decodeKeysetCursor(cursor, scope, fingerprint);
  const id = parseUuid(raw);
  if (value === undefined || id === null || rest.length > 0)
    throw new InvalidCursorError('invalid cursor');
  if (SORTS[sort].kind === 'int' && !/^-?\d{1,10}$/u.test(value))
    throw new InvalidCursorError('invalid cursor');
  if (SORTS[sort].kind === 'score' && !Number.isFinite(Number(value)))
    throw new InvalidCursorError('invalid cursor');
  return { value, id };
}
