import {
  inventoryPageSchema,
  pageDetailSchema,
  pagesPageSchema,
} from '@citeladder/contracts/site-health';
import { sql, type RawBuilder } from 'kysely';

import { policy } from '../../config.ts';
import type { Database } from '../../db/database.ts';
import { record, strings } from '../../db/json.ts';
import { WorkspaceScope } from '../../db/workspace-scope.ts';
import { notFound } from '../../errors.ts';
import { anchorDiagnosticsSql, readDiagnostics } from './anchor-diagnostics.ts';
import { loadCrawl, rootFailure, type Crawl } from './crawl.ts';
import { pageFilterFingerprint, type PageRowFilters } from './page-filters.ts';
import {
  measurementFields,
  pageCursor,
  pageRows,
  pageWindow,
  type PageRow,
  type PageSort,
} from './page-rows.ts';
import { shownIssueFilter } from './shown-issues.ts';
import {
  issueGroupId,
  issueOccurrence,
  ruleScoreRoles,
  ruleTitle,
  severityOrder,
  type IssueRow,
} from './rules.ts';
import { hash } from '../../crypto-text.ts';
import { crawlUrlList } from '../url-list.ts';
import { readFactsOnce } from '../facts-sql.ts';

type Paging = { limit: number; cursor: string | null };
const MAX_EVALUATIONS = policy.site_health.reads.max_detail_evaluations;

const pageSummary = (row: PageRow) => ({
  site_url_id: row.site_url_id,
  crawl_id: row.crawl_id,
  normalized_url: row.normalized_url,
  display_url: row.display_url,
  title: row.title,
  monitored: row.monitored,
  analysis_status: row.analysis_status,
  error_code: row.error_code,
  ...measurementFields(row),
  inbound_count: row.inbound_count,
  main_content_inbound_count: row.main_content_inbound_count,
});

const inventoryRow = (row: PageRow) => ({
  site_url_id: row.site_url_id,
  normalized_url: row.normalized_url,
  display_url: row.display_url,
  title: row.title,
  content_type: row.content_type,
  source: row.source,
  monitored: row.monitored,
  first_seen_at: row.first_seen_at?.toISOString() ?? null,
  last_seen_at: row.last_seen_at?.toISOString() ?? null,
  ...measurementFields(row),
});

async function window(
  db: Database,
  crawl: Crawl,
  scope: string,
  filters: PageRowFilters,
  sort: PageSort,
  paging: Paging,
) {
  const fingerprint = {
    crawl_id: crawl.id,
    ...pageFilterFingerprint(filters),
    sort,
  };
  const rows = await pageRows(db, crawl, {
    filters,
    sort,
    limit: paging.limit,
    after: pageCursor(paging.cursor, scope, fingerprint, sort),
  });
  return pageWindow(rows, paging.limit, scope, fingerprint);
}

export async function inventory(
  db: Database,
  workspaceId: string,
  crawlId: string,
  filters: PageRowFilters,
  paging: Paging,
) {
  const crawl = await loadCrawl(db, workspaceId, crawlId);
  const [{ items, next }, urlList] = await Promise.all([
    window(db, crawl, 'inventory', filters, 'url', paging),
    crawlUrlList(db, crawl),
  ]);
  return inventoryPageSchema.parse({
    items: items.map(inventoryRow),
    next_cursor: next,
    url_list: urlList,
  });
}

export async function pages(
  db: Database,
  workspaceId: string,
  crawlId: string,
  filters: PageRowFilters,
  sort: PageSort,
  paging: Paging,
) {
  const crawl = await loadCrawl(db, workspaceId, crawlId);
  const [{ items, next }, root, urlList] = await Promise.all([
    window(db, crawl, 'pages', filters, sort, paging),
    rootFailure(db, crawl),
    crawlUrlList(db, crawl),
  ]);
  return pagesPageSchema.parse({
    items: items.map(pageSummary),
    next_cursor: next,
    root_errors: root.errors,
    url_list: urlList,
  });
}

export async function requireAdmitted(db: Database, crawl: Crawl, siteUrlId: string) {
  const observed = await new WorkspaceScope(crawl.workspace_id)
    .selectFrom(db, 'site_url_observations')
    .select('id')
    .where('crawl_id', '=', crawl.id)
    .where('site_url_id', '=', siteUrlId)
    .executeTakeFirst();
  if (observed === undefined) throw notFound('Site URL');
}

const detailFacts = (facts: RawBuilder<unknown>) =>
  sql<Record<string, unknown>>`jsonb_build_object(
    'title', ${facts} -> 'title',
    'meta_description', ${facts} -> 'meta_description',
    'canonical_url', ${facts} -> 'canonical_url',
    'robots', ${facts} -> 'robots',
    'headings', jsonb_build_object('h1_count', ${facts} -> 'headings' -> 'h1_count',
      'counts', ${facts} -> 'headings' -> 'counts'),
    'links', jsonb_build_object('anchors',
      case when jsonb_typeof(${facts} -> 'links' -> 'anchors') = 'array' then (
        select coalesce(jsonb_agg(jsonb_build_object('is_internal', x -> 'is_internal')), '[]')
        from jsonb_array_elements(${facts} -> 'links' -> 'anchors') x) end),
    'images', jsonb_build_object('count', ${facts} -> 'images' -> 'count',
      'missing_alt', ${facts} -> 'images' -> 'missing_alt'),
    'body', jsonb_build_object('word_count', ${facts} -> 'body' -> 'word_count'),
    'structured_data', jsonb_build_object('types', ${facts} -> 'structured_data' -> 'types'),
    'delivery', ${facts} -> 'delivery',
    'blocking_resources', jsonb_build_object('total', ${facts} -> 'blocking_resources' -> 'total')
  )`;

function pageFacts(facts: Record<string, unknown>) {
  const headings = record(facts.headings);
  const links = record(facts.links).anchors;
  const anchors = Array.isArray(links) ? links.map(record) : null;
  const internal = anchors?.filter((anchor) => anchor.is_internal === true).length ?? null;
  const robots = record(facts.robots);
  const int = (value: unknown) => (typeof value === 'number' ? Math.trunc(value) : null);
  const text = (value: unknown) => (typeof value === 'string' && value !== '' ? value : null);
  const headingCounts = Object.values(record(headings.counts))
    .map(int)
    .filter((value) => value !== null);
  return {
    title: text(facts.title),
    meta_description: text(facts.meta_description),
    canonical_url: text(facts.canonical_url),
    robots_directives: (['noindex', 'nofollow'] as const).filter((name) => robots[name] === true),
    h1_count: int(headings.h1_count),
    heading_count: headingCounts.length
      ? headingCounts.reduce((sum, value) => sum + value, 0)
      : null,
    image_count: int(record(facts.images).count),
    image_missing_alt_count: int(record(facts.images).missing_alt),
    word_count: int(record(facts.body).word_count),
    internal_link_count: internal,
    external_link_count: anchors && internal !== null ? anchors.length - internal : null,
    structured_data_types: strings(record(facts.structured_data).types),
  };
}

function deliveryFacts(facts: Record<string, unknown>, htmlBytes: number | null) {
  const delivery = record(facts.delivery);
  const blocking = record(facts.blocking_resources);
  const value = <T>(key: string) => (delivery[key] ?? null) as T | null;
  const text = (key: string) =>
    typeof delivery[key] === 'string' && delivery[key] !== '' ? delivery[key] : null;
  return {
    field_cwv_available: false as const,
    status_code: value<number>('status_code'),
    ttfb_ms: value<number>('ttfb_ms'),
    wire_bytes: value<number>('wire_bytes'),
    decoded_bytes: value<number>('decoded_bytes'),
    html_bytes: htmlBytes,
    http_version: text('http_version'),
    compression: text('content_encoding'),
    cache_control: text('cache_control'),
    blocking_resource_count:
      Object.keys(blocking).length > 0 && typeof blocking.total === 'number'
        ? Math.trunc(blocking.total)
        : null,
  };
}

export async function pageDetail(
  db: Database,
  workspaceId: string,
  crawlId: string,
  siteUrlId: string,
) {
  const crawl = await loadCrawl(db, workspaceId, crawlId);
  const workspace = new WorkspaceScope(workspaceId);
  const [, [row], metric] = await Promise.all([
    requireAdmitted(db, crawl, siteUrlId),
    pageRows(db, crawl, { filters: { siteUrlId }, sort: 'url', limit: 1 }),
    workspace
      .selectFrom(db, 'site_page_link_metrics')
      .select([
        'inbound_count',
        'outbound_count',
        'main_content_inbound_count',
        'main_content_outbound_count',
        'nofollow_inbound_count',
        'source_page_count',
        'authority_share',
        'authority_rank',
        'top_inbound',
        'top_outbound',
        'formula_version',
      ])
      .select(anchorDiagnosticsSql(1).as('diagnostics'))
      .where('project_id', '=', crawl.project_id)
      .where('crawl_id', '=', crawl.id)
      .where('site_url_id', '=', siteUrlId)
      .where('extractor_version', '=', crawl.extractor_version)
      .orderBy('created_at')
      .orderBy('formula_version')
      .limit(1)
      .executeTakeFirst(),
  ]);
  if (row === undefined) throw notFound('Site URL');
  const diagnostics = metric && readDiagnostics(metric.diagnostics);
  const analysisId = row.analysis_id;
  const [analysis, issues, evaluations] = await Promise.all([
    analysisId === null
      ? undefined
      : workspace
          .selectFrom(db, 'site_page_analyses')
          .leftJoin('site_fetch_artifacts as f', (join) =>
            join
              .onRef('f.id', '=', 'site_page_analyses.artifact_id')
              .onRef('f.crawl_id', '=', 'site_page_analyses.crawl_id'),
          )
          .innerJoin('site_crawls as audited', (join) =>
            join
              .onRef('audited.id', '=', 'site_page_analyses.crawl_id')
              .onRef('audited.workspace_id', '=', 'site_page_analyses.workspace_id'),
          )
          .select([
            'audited.extractor_version',
            'audited.analyzer_version',
            'audited.rule_catalog_version',
            'audited.scoring_version',
            'site_page_analyses.id',
            'site_page_analyses.page_kind_evidence',
            'site_page_analyses.page_traits',
            'f.id as artifact_id',
            readFactsOnce('f.normalized_facts', detailFacts).as('normalized_facts'),
            'f.decoded_bytes',
          ])
          .where('site_page_analyses.id', '=', analysisId)
          .executeTakeFirstOrThrow(),
    analysisId === null
      ? []
      : sql<IssueRow>`
          select i.*, e.reason_code from site_issues i
          join site_rule_evaluations e on e.analysis_id = i.analysis_id and e.id = i.evaluation_id
          join site_page_analyses a on a.id = ${analysisId}
          where i.workspace_id = ${workspaceId} and ${shownIssueFilter('i', 'a')}
          order by i.created_at, i.id`
          .execute(db)
          .then((result) => result.rows),
    analysisId === null
      ? []
      : workspace
          .selectFrom(db, 'site_rule_evaluations')
          .selectAll()
          .where((eb) =>
            eb(
              'id',
              '=',
              eb.fn.any(sql<string[]>`(select a.source_evaluation_ids from site_page_analyses a
                where a.workspace_id = ${workspaceId} and a.id = ${analysisId})::uuid[]`),
            ),
          )
          .orderBy(severityOrder('severity'))
          .orderBy(sql`rule_id collate "C"`)
          .orderBy('id')
          .limit(MAX_EVALUATIONS)
          .execute(),
  ]);
  const facts = record(analysis?.normalized_facts);
  const page = {
    site_url_id: row.site_url_id,
    normalized_url: row.normalized_url,
    display_url: row.display_url,
    title: row.title,
    page_kind: row.page_kind,
  };
  return pageDetailSchema.parse({
    ...measurementFields(row),
    internal_links: metric
      ? {
          inbound_count: metric.inbound_count,
          outbound_count: metric.outbound_count,
          main_content_inbound_count: metric.main_content_inbound_count,
          main_content_outbound_count: metric.main_content_outbound_count,
          nofollow_inbound_count: metric.nofollow_inbound_count,
          source_page_count: metric.source_page_count,
          authority_share: metric.authority_share,
          authority_rank: metric.authority_rank,
          authority_scope: 'observed_crawl',
          observed_crawl_incomplete: crawl.sample_mode || !crawl.inventory_complete,
          anchor_diagnostics: diagnostics?.rows ?? [],
          anchor_diagnostic_counts: diagnostics?.counts,
          anchor_diagnostics_truncated: diagnostics?.truncated,
          top_inbound: metric.top_inbound ?? [],
          top_outbound: metric.top_outbound ?? [],
          formula_version: metric.formula_version,
        }
      : null,
    site_url_id: row.site_url_id,
    crawl_id: crawl.id,
    normalized_url: row.normalized_url,
    url_hash: hash(row.normalized_url),
    display_url: row.display_url,
    title: row.title,
    analysis_status: row.analysis_status,
    error_code: row.error_code,
    field_cwv_available: false,
    page_kind_evidence: analysis ? record(analysis.page_kind_evidence) : null,
    page_traits: analysis ? strings(analysis.page_traits) : null,
    issue_count: analysis ? issues.length : null,
    facts: analysis?.artifact_id ? pageFacts(facts) : null,
    delivery: deliveryFacts(facts, analysis?.decoded_bytes ?? null),
    issues: issues.map((issue) => ({
      ...issueOccurrence(issue, page),
      group_id: issueGroupId(crawl.id, issue.rule_id),
      score_roles: ruleScoreRoles(issue.rule_id),
    })),
    evaluations: evaluations.map((evaluation) => ({
      id: evaluation.id,
      rule_id: evaluation.rule_id,
      title: ruleTitle(evaluation.rule_id),
      dimension: evaluation.dimension,
      category: evaluation.category,
      severity: evaluation.severity,
      finding_class: evaluation.finding_class,
      outcome: evaluation.outcome,
      display_applicability: evaluation.display_applicability,
      score_applicability: evaluation.score_applicability,
      checklist_membership: strings(evaluation.score_roles).length > 0,
      reason_code: evaluation.reason_code,
      score_roles: strings(evaluation.score_roles),
      aeo_pillar: evaluation.readiness_dimension,
      weight: evaluation.weight,
      evidence: record(evaluation.evidence),
      analyzer_version: evaluation.analyzer_version,
      rule_version: evaluation.rule_version,
      created_at: evaluation.created_at.toISOString(),
    })),
    artifact_id: analysis?.artifact_id ?? null,
    extractor_version: (analysis ?? crawl).extractor_version,
    analyzer_version: (analysis ?? crawl).analyzer_version,
    rule_version: (analysis ?? crawl).rule_catalog_version,
    scoring_version: (analysis ?? crawl).scoring_version,
  });
}
