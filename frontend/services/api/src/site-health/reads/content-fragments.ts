import { USABLE_CRAWL_STATUSES } from '@citeladder/contracts/site-health';
import { sql } from 'kysely';
import { readFactsOnce } from '../facts-sql.ts';
import { policy } from '../../config.ts';
import type { Database } from '../../db/database.ts';
import { record, strings } from '../../db/json.ts';
import { lexicalTokens } from '../../analysis/lexical.ts';
import { compareText, scalarText, stripTrailing } from '../../text-order.ts';
import type { Scope } from '../../opportunities/sources.ts';
import {
  analysedPagesQuery,
  currentSiteCrawlQuery,
  latestPagesQuery,
  type ViewCrawl,
} from './crawl.ts';

const p = policy.agent_context;
export const comparableUrl = (value: string) =>
  stripTrailing(
    value
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//u, '')
      .replace(/^www\./u, ''),
    '/',
  );
function clean(value: unknown, cap = p.content_context_field_max_chars) {
  return [...scalarText(value)]
    .filter((character) => {
      const code = character.codePointAt(0)!;
      return code > 159 || (code > 31 && code < 127) || code === 9 || code === 10;
    })
    .join('')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, cap);
}
type PageRow = Awaited<ReturnType<ReturnType<typeof rowsQuery>['execute']>>[number];
type Page = { site_url_id: string; normalized_url: string; final_url: string | null };
type Listed = Awaited<ReturnType<typeof listedPages>>[number];
function listedPages(db: Database, crawl: ViewCrawl) {
  return latestPagesQuery(db, crawl)
    .where('a.finalized_at', 'is not', null)
    .where('f.normalized_facts', 'is not', null)
    .select(['a.id', 'u.id as site_url_id', 'u.normalized_url', 'u.latest_title', 'f.final_url'])
    .execute();
}
function rowsQuery(db: Database, crawl: ViewCrawl, analysisIds: string[]) {
  return analysedPagesQuery(db, crawl)
    .where('a.id', 'in', analysisIds)
    .where(
      sql<boolean>`jsonb_typeof(f.normalized_facts) = 'object' and f.normalized_facts <> '{}'::jsonb`,
    )
    .select([
      'u.id as site_url_id',
      'u.normalized_url',
      'a.page_kind',
      'a.id as analysis_id',
      'a.analyzer_version',
      'a.classifier_version',
      'a.scoring_version',
      'f.id as artifact_id',
      'f.final_url',
      readFactsOnce(
        'f.normalized_facts',
        (facts) => sql<Record<string, unknown>>`jsonb_build_object(
          'title', ${facts}->'title',
          'meta_description', ${facts}->'meta_description',
          'headings', jsonb_build_object('h1_texts', ${facts}->'headings'->'h1_texts',
            'h2_texts', ${facts}->'headings'->'h2_texts'),
          'structured_data', jsonb_build_object('types', ${facts}->'structured_data'->'types'),
          'body', jsonb_build_object('text', ${facts}->'body'->'text')
        )`,
      ).as('normalized_facts'),
      'f.content_hash',
      'f.fetched_at',
      'f.extractor_version',
    ]);
}
function pageBlock(row: PageRow, target: boolean) {
  const facts = record(row.normalized_facts),
    headings = record(facts.headings);
  return {
    site_url_id: row.site_url_id,
    page_kind: row.page_kind,
    structured_data_types: strings(record(facts.structured_data).types).map((value) =>
      clean(value),
    ),
    final_url: clean(row.final_url || row.normalized_url),
    title: clean(facts.title),
    meta_description: clean(facts.meta_description),
    h1: strings(headings.h1_texts)
      .slice(0, p.context_max_h1)
      .map((value) => clean(value)),
    h2: strings(headings.h2_texts)
      .slice(0, p.context_max_h2)
      .map((value) => clean(value)),
    body_text: clean(
      record(facts.body).text,
      target ? p.content_context_target_body_chars : p.content_context_per_page_body_chars,
    ),
  };
}
function isTarget(row: Page, target: string) {
  return (
    Boolean(target) &&
    [row.final_url ?? '', row.normalized_url].some((url) => comparableUrl(url) === target)
  );
}
type Ranking = { terms: Set<string>; target: string; monitored: Set<string> };
function cheapScore(page: Listed, { terms, target, monitored }: Ranking) {
  if (isTarget(page, target)) return p.content_score_target_url;
  const overlap = (value: unknown) => overlapOf(terms, value);
  return (
    p.content_score_title * overlap(page.latest_title) +
    p.content_score_url * overlap(page.normalized_url) +
    (monitored.has(page.site_url_id) ? p.content_score_monitored : 0)
  );
}
const overlapOf = (terms: Set<string>, value: unknown) =>
  [...lexicalTokens(scalarText(value), 3)].filter((term) => terms.has(term)).length;
function score(row: PageRow, { terms, target, monitored }: Ranking) {
  if (isTarget(row, target)) return p.content_score_target_url;
  const facts = record(row.normalized_facts),
    headings = record(facts.headings);
  const overlap = (value: unknown) => overlapOf(terms, value);
  return (
    p.content_score_title * overlap(facts.title) +
    p.content_score_h1 * overlap(strings(headings.h1_texts).join(' ')) +
    p.content_score_h2 * overlap(strings(headings.h2_texts).join(' ')) +
    p.content_score_url * overlap(row.normalized_url) +
    p.content_score_body *
      overlap(scalarText(record(facts.body).text).slice(0, p.content_context_per_page_body_chars)) +
    (monitored.has(row.site_url_id) ? p.content_score_monitored : 0)
  );
}
function projection(ordered: PageRow[], target: string) {
  const pages: ReturnType<typeof pageBlock>[] = [],
    provenance: Record<string, unknown>[] = [],
    omissions: { reason: string; count: number }[] = [];
  let charCount = 0,
    skipped = 0;
  for (const [index, row] of ordered.entries()) {
    if (pages.length >= p.content_context_max_pages) {
      omissions.push({ reason: 'page_limit', count: ordered.length - index });
      break;
    }
    const page = pageBlock(row, isTarget(row, target));
    const size = Object.values(page).reduce(
      (sum, value) => sum + (Array.isArray(value) ? value.join('').length : value.length),
      0,
    );
    if (charCount + size > p.content_context_max_chars) {
      skipped++;
      continue;
    }
    charCount += size;
    pages.push(page);
    provenance.push({
      site_url_id: row.site_url_id,
      analysis_id: row.analysis_id,
      artifact_id: row.artifact_id,
      content_hash: row.content_hash,
      fetched_at: row.fetched_at?.toISOString() ?? null,
      extractor_version: row.extractor_version,
      analyzer_version: row.analyzer_version,
      classifier_version: row.classifier_version,
      scoring_version: row.scoring_version,
    });
  }
  if (skipped) omissions.push({ reason: 'character_budget', count: skipped });
  return {
    pages,
    summary: {
      page_count: pages.length,
      char_count: charCount,
      provenance,
      omissions,
      site_url_ids: provenance.map((row) => row.site_url_id),
      artifact_ids: provenance.map((row) => row.artifact_id),
      selection_policy_version: p.content_crawl_fragment_selection_version,
    },
  };
}
export async function selectContentFragments(
  db: Database,
  scope: Scope,
  query = '',
  targetUrl = '',
  crawlId?: string,
) {
  const candidate = crawlId
    ? db
        .selectFrom('site_crawls')
        .where('workspace_id', '=', scope.workspaceId)
        .where('project_id', '=', scope.projectId)
        .where('id', '=', crawlId)
        .where('status', 'in', USABLE_CRAWL_STATUSES)
    : currentSiteCrawlQuery(db, scope.workspaceId, scope.projectId);
  const chosen = await candidate
    .select(['id', 'workspace_id', 'project_id', 'created_at', 'configuration', 'completed_at'])
    .executeTakeFirst();
  const listed = chosen ? await listedPages(db, chosen) : [];
  const unusable = {
    pages: [],
    summary: {
      ...(crawlId ? { crawl_id: crawlId } : {}),
      omissions: [{ reason: 'no_usable_crawl' }],
      selection_policy_version: p.content_crawl_fragment_selection_version,
    },
  };
  if (!chosen || !listed.length) return unusable;
  const crawl = chosen;
  const profile = await db
    .selectFrom('site_health_profiles')
    .select(['root_url', 'root_host'])
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .executeTakeFirst();
  const monitored = new Set(
    (
      await db
        .selectFrom('monitored_site_urls')
        .select('site_url_id')
        .where('workspace_id', '=', scope.workspaceId)
        .where('project_id', '=', scope.projectId)
        .where('active', '=', true)
        .execute()
    ).map((row) => row.site_url_id),
  );
  const terms = lexicalTokens(query, 3),
    target = comparableUrl(targetUrl);
  const ranking = { terms, target, monitored };
  const home = (row: Page) =>
    comparableUrl(row.normalized_url) === comparableUrl(profile?.root_url ?? '') ||
    comparableUrl(row.normalized_url) === comparableUrl(profile?.root_host ?? '');
  const tier = (row: Page) => {
    if (home(row)) return 0;
    return monitored.has(row.site_url_id) ? 1 : 2;
  };
  const background = (row: Page) => home(row) && !isTarget(row, target);
  const rank = <T extends Page>(pages: T[], scoreOf: (page: T) => number) =>
    pages
      .map((page) => ({
        page,
        target: Number(isTarget(page, target)),
        background: Number(background(page)),
        score: scoreOf(page),
        tier: tier(page),
      }))
      .sort(
        (a, b) =>
          (terms.size || target
            ? b.target - a.target || a.background - b.background || b.score - a.score
            : a.tier - b.tier) ||
          compareText(a.page.normalized_url, b.page.normalized_url) ||
          compareText(a.page.site_url_id, b.page.site_url_id),
      )
      .map(({ page }) => page);
  const candidateCount =
    p.content_context_max_pages + p.content_context_candidate_margin + (target ? 1 : 0);
  const candidates = rank(listed, (page) => cheapScore(page, ranking)).slice(0, candidateCount);
  const rows = await rowsQuery(
    db,
    crawl,
    candidates.map((page) => page.id),
  ).execute();
  if (!rows.length) return unusable;
  const result = projection(
    rank(rows, (row) => score(row, ranking)),
    target,
  );
  if (listed.length > candidates.length)
    result.summary.omissions.push({
      reason: 'candidate_limit',
      count: listed.length - candidates.length,
    });
  return {
    pages: result.pages,
    summary: {
      ...result.summary,
      crawl_id: crawl.id,
      crawl_completed_at: crawl.completed_at?.toISOString() ?? null,
    },
  };
}
