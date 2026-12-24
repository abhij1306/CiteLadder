import {
  ACTIVE_CRAWL_STATUSES,
  isTerminalCrawl,
  isUsableCrawl,
  USABLE_CRAWL_STATUSES,
} from '@citeladder/contracts/site-health';
import { sql, type RawBuilder } from 'kysely';

import { policy } from '../../config.ts';
import type { Database } from '../../db/database.ts';
import { record, strings } from '../../db/json.ts';
import { WorkspaceScope } from '../../db/workspace-scope.ts';
import { notFound } from '../../errors.ts';
import { parseUuid } from '../../http/uuid.ts';
import { isPageRerun, pageRerunSql } from '../page-rerun.ts';
import { canonicalIdentity } from '../url-identity.ts';
import { CRAWL_COLUMNS, type Crawl, type ProjectedCrawl } from '../site-task.ts';
import { siteLevelRuleOf } from './rules.ts';
import { botBlockCounts, botBlockShareReached, failedAs } from '../task-outcome.ts';

const reads = policy.site_health.reads;

export type { Crawl };
export type FailureSummary = {
  code: string;
  message: string;
  attempts: number | null;
  status_code: number | null;
  target_url: string;
};

export const isTerminal = (crawl: Crawl) => isTerminalCrawl(crawl.status);

const crawlRow = (db: Database, workspaceId: string, crawlId: string) =>
  new WorkspaceScope(workspaceId).selectFrom(db, 'site_crawls').where('id', '=', crawlId);

export async function crawlStatus(db: Database, workspaceId: string, crawlId: string) {
  const row = await crawlRow(db, workspaceId, crawlId).select('status').executeTakeFirst();
  return row?.status ?? null;
}

export async function loadCrawl(db: Database, workspaceId: string, crawlId: string) {
  const crawl = await crawlRow(db, workspaceId, crawlId).select(CRAWL_COLUMNS).executeTakeFirst();
  if (crawl === undefined) throw notFound('Crawl');
  return crawl;
}

export async function loadProjectedCrawl(db: Database, workspaceId: string, crawlId: string) {
  const crawl = await crawlRow(db, workspaceId, crawlId).selectAll().executeTakeFirst();
  if (crawl === undefined) throw notFound('Crawl');
  return crawl;
}

const PUBLISHED_STATUSES = ['completed', 'partially_completed'];

function siteViewSql(alias: string) {
  const ref = (column: string) => sql.ref(alias + '.' + column);
  return sql<boolean>`(${ref('status')} = any(${PUBLISHED_STATUSES}::text[])
    or (${ref('status')} = 'cancelled' and exists (
      select 1 from site_health_snapshots s
      where s.workspace_id = ${ref('workspace_id')} and s.project_id = ${ref('project_id')}
        and s.crawl_id = ${ref('id')})))`;
}

function siteCrawls(db: Database, workspaceId: string, projectId: string) {
  return new WorkspaceScope(workspaceId)
    .selectFrom(db, 'site_crawls')
    .where('project_id', '=', projectId)
    .where(sql<boolean>`not ${pageRerunSql}`)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc');
}

export function currentSiteCrawlQuery(
  db: Database,
  workspaceId: string,
  projectId: string,
  { completedAfter }: { completedAfter?: string } = {},
) {
  let usable = siteCrawls(db, workspaceId, projectId).where(siteViewSql('site_crawls'));
  if (completedAfter !== undefined)
    usable = usable.where('completed_at', '>', sql<Date>`${completedAfter}::timestamptz`);
  return usable.limit(1);
}

export async function currentSiteCrawl(
  db: Database,
  workspaceId: string,
  projectId: string,
): Promise<ProjectedCrawl | null> {
  const crawl = await currentSiteCrawlQuery(db, workspaceId, projectId)
    .selectAll()
    .executeTakeFirst();
  return crawl ?? null;
}

export type ViewCrawl = Pick<
  Crawl,
  'id' | 'workspace_id' | 'project_id' | 'created_at' | 'configuration'
>;

function auditAt(alias: string) {
  const started = sql.ref(alias + '.started_at');
  const created = sql.ref(alias + '.created_at');
  return sql`coalesce(${started}, ${created})`;
}

function nextSiteAudit(crawl: ViewCrawl) {
  return sql`(select min(${auditAt('n')}) from site_crawls n
    where n.workspace_id = ${crawl.workspace_id} and n.project_id = ${crawl.project_id}
      and not coalesce(n.configuration->>'page_rerun' = 'true', false)
      and ${siteViewSql('n')}
      and (n.created_at, n.id) > (${crawl.created_at}::timestamptz, ${crawl.id}::uuid))`;
}

function trackedPage(crawl: ViewCrawl, siteUrlId: RawBuilder<unknown>) {
  return sql`exists (
    select 1 from monitored_site_urls m
    where m.workspace_id = ${crawl.workspace_id} and m.project_id = ${crawl.project_id}
      and m.site_url_id = ${siteUrlId} and m.active and m.fill_order is not null)`;
}

function ownAudits(crawl: ViewCrawl, onePage: RawBuilder<unknown>) {
  return sql`select a.site_url_id, a.crawl_id, a.id as analysis_id, a.status, a.created_at
    from site_page_analyses a
    where a.workspace_id = ${crawl.workspace_id} and a.crawl_id = ${crawl.id} and a.is_current
      ${onePage}`;
}

export function pageAuditsSql(
  crawl: ViewCrawl,
  page?: RawBuilder<unknown>,
  facts?: RawBuilder<unknown>,
) {
  const onePage = (column: string) => (page ? sql`and ${sql.ref(column)} = ${page}` : sql``);
  const audits = ownAudits(crawl, onePage('a.site_url_id'));
  const own = facts
    ? sql`select site_url_id, ${crawl.id}::uuid as crawl_id, analysis_id, status,
          ${crawl.created_at}::timestamptz as created_at from ${facts} f
        union all
        select * from (${audits}) a where not exists (select 1 from ${facts} f)`
    : audits;
  if (isPageRerun(crawl))
    return sql`select distinct on (a.site_url_id) a.site_url_id, a.crawl_id, a.analysis_id, a.status
      from (${own}) a order by a.site_url_id, a.created_at desc, a.analysis_id desc`;
  const before = sql`coalesce(${nextSiteAudit(crawl)}, 'infinity'::timestamptz)`;
  const began = sql`(select ${auditAt('x')} from site_crawls x
    where x.workspace_id = ${crawl.workspace_id} and x.id = ${crawl.id})`;
  return sql`select distinct on (v.site_url_id) v.site_url_id, v.crawl_id, v.analysis_id, v.status
    from (
      -- The crawl's own analyses.
      select a.*, ${began} as audit_at from (${own}) a
      union all
      -- Audits of tracked pages since the crawl began. Led by the crawls that
      -- began since, so the newest crawl reads nothing here.
      select a.site_url_id, a.crawl_id, a.id as analysis_id, a.status, a.created_at,
        ${auditAt('c')} as audit_at
      from site_crawls c
      join site_page_analyses a on a.workspace_id = c.workspace_id and a.crawl_id = c.id
        and a.is_current and a.finalized_at is not null
      where c.workspace_id = ${crawl.workspace_id} and c.project_id = ${crawl.project_id}
        and c.id <> ${crawl.id} and ${auditAt('c')} >= ${began} and ${auditAt('c')} < ${before}
        ${onePage('a.site_url_id')} and ${trackedPage(crawl, sql.ref('a.site_url_id'))}
      union all
      -- The latest earlier audit of each tracked page the crawl never analyzed,
      -- looked up per page so the read never scans the project's history. The set
      -- difference stays linear whatever a new crawl's row estimates are.
      select e.site_url_id, e.crawl_id, e.analysis_id, e.status, e.created_at, e.audit_at
      from (
        select m.site_url_id from monitored_site_urls m
        where m.workspace_id = ${crawl.workspace_id} and m.project_id = ${crawl.project_id}
          and m.active and m.fill_order is not null ${onePage('m.site_url_id')}
        except
        select own.site_url_id from (${own}) own
        except
        -- The crawl found these pages removed, so their earlier audit no longer describes them.
        select t.site_url_id from site_crawl_tasks t
        where t.workspace_id = ${crawl.workspace_id} and t.crawl_id = ${crawl.id}
          and t.task_kind = 'analyze' and t.status = 'failed' and ${failedAs('t', ['gone'])}
          ${onePage('t.site_url_id')}
      ) m
      cross join lateral (
        select a.site_url_id, a.crawl_id, a.id as analysis_id, a.status, a.created_at,
          ${auditAt('c')} as audit_at
        from site_page_analyses a
        join site_crawls c on c.workspace_id = a.workspace_id and c.id = a.crawl_id
        where a.workspace_id = ${crawl.workspace_id} and a.site_url_id = m.site_url_id
          and a.is_current and a.finalized_at is not null
          and c.project_id = ${crawl.project_id} and c.id <> ${crawl.id} and ${auditAt('c')} < ${began}
        order by ${auditAt('c')} desc, a.created_at desc, a.id desc
        limit 1
      ) e
    ) v
    order by v.site_url_id, v.audit_at desc, v.created_at desc, v.analysis_id desc`;
}

export async function auditedPagesView(db: Database, crawl: ViewCrawl) {
  if (isPageRerun(crawl)) return undefined;
  const { rows } = await sql<{ crawl_id: string; site_url_id: string }>`
    select v.crawl_id, v.site_url_id from (${pageAuditsSql(crawl)}) v`.execute(db);
  const crawlIds = rows.map((row) => row.crawl_id);
  const siteUrlIds = rows.map((row) => row.site_url_id);
  return sql`(select * from unnest(${crawlIds}::uuid[], ${siteUrlIds}::uuid[])
    as audited(crawl_id, site_url_id))`;
}

export function latestPagesQuery(db: Database, crawl: ViewCrawl) {
  return analysedPagesQuery(db, crawl).where(
    sql<boolean>`a.id = any(array(select v.analysis_id from (${pageAuditsSql(crawl)}) v))`,
  );
}

export function analysedPagesQuery(
  db: Database,
  crawl: Pick<ViewCrawl, 'workspace_id' | 'project_id'>,
) {
  return db
    .selectFrom('site_page_analyses as a')
    .innerJoin('site_fetch_artifacts as f', (join) =>
      join
        .onRef('f.id', '=', 'a.artifact_id')
        .onRef('f.workspace_id', '=', 'a.workspace_id')
        .onRef('f.crawl_id', '=', 'a.crawl_id'),
    )
    .innerJoin('site_urls as u', (join) =>
      join
        .onRef('u.id', '=', 'a.site_url_id')
        .onRef('u.workspace_id', '=', 'a.workspace_id')
        .onRef('u.project_id', '=', 'a.project_id'),
    )
    .where('a.workspace_id', '=', crawl.workspace_id)
    .where('a.project_id', '=', crawl.project_id);
}

export function viewIssuesSql(crawl: ViewCrawl, alias = 'i', view?: RawBuilder<unknown>) {
  const ref = (column: string) => sql.ref(`${alias}.${column}`);
  const own = sql`${ref('workspace_id')} = ${crawl.workspace_id} and ${ref('crawl_id')} = ${crawl.id}
    and ${ref('is_current')}`;
  if (isPageRerun(crawl)) return own;
  const siteLevel = siteLevelRuleOf(alias);
  const pages = view ?? sql`(${pageAuditsSql(crawl)})`;
  return sql`${ref('workspace_id')} = ${crawl.workspace_id} and ${ref('project_id')} = ${crawl.project_id}
    and ${ref('is_current')}
    and ${ref('crawl_id')} = any(array(
      select ${crawl.id}::uuid union select v.crawl_id from ${pages} v))
    and (
      (${siteLevel} and ${ref('crawl_id')} = ${crawl.id})
      or (not ${siteLevel} and (${ref('crawl_id')}, ${ref('site_url_id')}) in (
        select v.crawl_id, v.site_url_id from ${pages} v)))`;
}

function usableSiteCrawls(db: Database, crawl: ViewCrawl) {
  return siteCrawls(db, crawl.workspace_id, crawl.project_id)
    .select(['id', 'workspace_id', 'project_id', 'configuration', 'started_at', 'created_at'])
    .where(siteViewSql('site_crawls'));
}

const crawlKey = (crawl: ViewCrawl) => sql`(${crawl.created_at}::timestamptz, ${crawl.id}::uuid)`;

export async function adjacentSiteCrawls(db: Database, crawl: ViewCrawl) {
  const [previous, next] = await Promise.all([
    usableSiteCrawls(db, crawl)
      .where(sql<boolean>`(created_at, id) < ${crawlKey(crawl)}`)
      .limit(1)
      .executeTakeFirst(),
    usableSiteCrawls(db, crawl)
      .where(sql<boolean>`(created_at, id) > ${crawlKey(crawl)}`)
      .clearOrderBy()
      .orderBy('created_at')
      .orderBy('id')
      .limit(1)
      .executeTakeFirst(),
  ]);
  return { previous: previous ?? null, next: next ?? null };
}

export async function foldingSiteCrawl(db: Database, rerun: Crawl): Promise<Crawl | null> {
  if (!isPageRerun(rerun)) return null;
  const crawl = await siteCrawls(db, rerun.workspace_id, rerun.project_id)
    .selectAll()
    .where(siteViewSql('site_crawls'))
    .where(sql<boolean>`(created_at, id) < (${rerun.created_at}::timestamptz, ${rerun.id}::uuid)`)
    .limit(1)
    .executeTakeFirst();
  return crawl ?? null;
}

export async function foldedRerunId(db: Database, current: ViewCrawl): Promise<string | null> {
  const rerun = await new WorkspaceScope(current.workspace_id)
    .selectFrom(db, 'site_crawls')
    .select('id')
    .where('project_id', '=', current.project_id)
    .where(pageRerunSql)
    .where('status', 'in', USABLE_CRAWL_STATUSES)
    .where(
      sql<boolean>`(created_at, id) > (${current.created_at}::timestamptz, ${current.id}::uuid)`,
    )
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
  return rerun?.id ?? null;
}

export function currentSiteSnapshotQuery(db: Database, workspaceId: string, projectId: string) {
  return new WorkspaceScope(workspaceId)
    .selectFrom(db, 'site_health_snapshots')
    .where('project_id', '=', projectId)
    .where('crawl_id', '=', currentSiteCrawlQuery(db, workspaceId, projectId).select('id'))
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1);
}

export async function dashboardCrawl(
  db: Database,
  workspaceId: string,
  projectId: string,
  crawlId: string | null,
): Promise<ProjectedCrawl | null> {
  if (crawlId !== null) return loadProjectCrawl(db, workspaceId, projectId, crawlId);
  const crawls = siteCrawls(db, workspaceId, projectId).selectAll();
  const active = await crawls
    .where('status', 'in', ACTIVE_CRAWL_STATUSES)
    .limit(1)
    .executeTakeFirst();
  if (active !== undefined) return active;
  return (
    (await currentSiteCrawl(db, workspaceId, projectId)) ??
    (await crawls.limit(1).executeTakeFirst()) ??
    null
  );
}

export async function resolveUsableCrawl(
  db: Database,
  workspaceId: string,
  projectId: string,
  crawlId: string | null,
): Promise<Crawl | null> {
  if (crawlId === null) return currentSiteCrawl(db, workspaceId, projectId);
  const crawl = await loadProjectCrawl(db, workspaceId, projectId, crawlId);
  if (crawl.status !== 'cancelled') return isUsableCrawl(crawl.status) ? crawl : null;
  const published = await siteCrawls(db, workspaceId, projectId)
    .select('id')
    .where('id', '=', crawlId)
    .where(siteViewSql('site_crawls'))
    .executeTakeFirst();
  return published ? crawl : currentSiteCrawl(db, workspaceId, projectId);
}

async function loadProjectCrawl(
  db: Database,
  workspaceId: string,
  projectId: string,
  crawlId: string,
) {
  const crawl = await new WorkspaceScope(workspaceId)
    .selectFrom(db, 'site_crawls')
    .selectAll()
    .where('project_id', '=', projectId)
    .where('id', '=', crawlId)
    .executeTakeFirst();
  if (crawl === undefined) throw notFound('Crawl');
  return crawl;
}

export const countDisclosure = (crawl: Crawl) =>
  record(crawl.configuration).count_disclosure === true;

function inheritedCrawlIds(crawl: Crawl): string[] {
  if (crawl.sample_mode) return [];
  const ids = strings(record(crawl.configuration)[reads.inventory_source_crawl_ids_key]).map(
    (value) => parseUuid(value),
  );
  return [...new Set(ids.filter((id): id is string => id !== null && id !== crawl.id))];
}

export const inventoryCrawlIds = (crawl: Crawl) => [crawl.id, ...inheritedCrawlIds(crawl)];

const FAILURE_MESSAGES: Record<string, string> = {
  dns_resolution_failed: 'The domain could not be resolved (DNS)',
  connection_failed: 'The site could not be reached (connection failed)',
  timeout: 'The site did not answer in time',
  robots_denied: "The site's robots.txt disallows the crawler from fetching the start URL",
  access_blocked:
    "Access blocked: the site answered robots.txt with 401/403, so the crawler stopped rather than work around the site's access controls",
  robots_unavailable:
    "The site's robots.txt could not be read (server error, rate limit or network failure), so fetching paused (a temporary disallow)",
  robots_rules_limit: "The site's robots.txt has more rules than the crawler can check",
  analysis_timeout: 'The start URL took too long to analyze',
  bot_blocked: 'The site answered the start URL with a bot-protection challenge',
  ssrf_blocked: 'The start URL is not permitted by the crawl safety policy',
  redirect_limit: 'The start URL redirected too many times',
  response_too_large: "The start URL's response was too large to process",
  unsupported_content_type: 'The start URL did not return an HTML page',
  malformed_response: 'The site returned a response that could not be read',
  tls_cert_expired: "The site's TLS certificate has expired",
  tls_cert_not_yet_valid: "The site's TLS certificate is not valid yet",
  tls_cert_self_signed: "The site's TLS certificate is self-signed",
  tls_cert_hostname_mismatch: "The site's TLS certificate does not name this domain",
  tls_cert_untrusted: "The site's TLS certificate chain is incomplete or not trusted",
  tls_cert_revoked: "The site's TLS certificate has been revoked",
  tls_cert_invalid: "The site's TLS certificate is invalid",
};

const BOT_BLOCK_STOP_MESSAGE =
  "The site answered most of the crawler's page requests with a bot-protection challenge, so the crawl stopped early";

export function failureMessage(code: string, statusCode: number | null, attempts: number | null) {
  const tries = Math.max(attempts ?? 0, 1);
  if ((code === 'http_4xx' || code === 'http_5xx') && statusCode !== null) {
    return code === 'http_5xx' && tries > 1
      ? `The site returned HTTP ${statusCode} after ${tries} attempts`
      : `The site returned HTTP ${statusCode} for the start URL`;
  }
  const base = FAILURE_MESSAGES[code];
  if (base === undefined) return 'The crawl failed before it could fetch the start URL';
  return tries > 1 ? `${base} after ${tries} attempts` : base;
}

async function botBlockStop(workspace: WorkspaceScope, db: Database, crawl: Crawl) {
  const counts = await workspace
    .selectFrom(db, 'site_crawl_tasks')
    .select(botBlockCounts('site_crawl_tasks'))
    .where('crawl_id', '=', crawl.id)
    .where('task_kind', '=', 'analyze')
    .executeTakeFirstOrThrow();
  if (!botBlockShareReached(counts)) return null;
  const summary: FailureSummary = {
    code: 'bot_blocked',
    message: BOT_BLOCK_STOP_MESSAGE,
    attempts: null,
    status_code: null,
    target_url: crawl.root_url,
  };
  return { summary, errors: [] };
}

export async function rootFailure(db: Database, crawl: Crawl) {
  if (crawl.status !== 'failed') return { summary: null, errors: [] };
  const workspace = new WorkspaceScope(crawl.workspace_id);
  const stop = await botBlockStop(workspace, db, crawl);
  if (stop) return stop;
  const task = await workspace
    .selectFrom(db, 'site_crawl_tasks')
    .select(['id', 'status', 'error_code', 'attempt_count', 'requested_url'])
    .where('crawl_id', '=', crawl.id)
    .where('task_kind', '=', 'analyze')
    .where('url_hash', '=', canonicalIdentity(crawl.root_url).hash)
    .orderBy('generation', 'desc')
    .orderBy('created_at', 'desc')
    .executeTakeFirst();
  if (task?.status !== 'failed') return { summary: null, errors: [] };
  const attempts = await workspace
    .selectFrom(db, 'site_fetch_attempts')
    .select(['method', 'outcome', 'error_code', 'status_code', 'latency_ms'])
    .where('crawl_id', '=', crawl.id)
    .where('task_id', '=', task.id)
    .orderBy('attempt_number')
    .orderBy('request_ordinal')
    .execute();
  const target = task.requested_url || crawl.root_url;
  const terminal = attempts.at(-1);
  const code = terminal?.error_code || task.error_code || '';
  const statusCode = terminal?.status_code ?? null;
  const attemptCount = task.attempt_count || null;
  return {
    summary: {
      code,
      message: failureMessage(code, statusCode, attemptCount),
      attempts: attemptCount,
      status_code: statusCode,
      target_url: target,
    },
    errors: attempts
      .filter((row) => row.outcome === reads.fetch_attempt_error_outcome)
      .map((row) => ({
        method: row.method || 'GET',
        target,
        outcome: row.outcome,
        error_code: row.error_code,
        status_code: row.status_code,
        latency_ms: row.latency_ms,
      })),
  };
}
