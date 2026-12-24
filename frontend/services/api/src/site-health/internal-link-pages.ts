import { sql, type RawBuilder } from 'kysely';
import { internalLinkPageSchema, type InternalLinkPage } from '@citeladder/contracts/site-health';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { record, strings } from '../db/json.ts';
import type { LinkContext } from './internal-link-candidates.ts';
import { plainText, sourcePassages } from './internal-link-placements.ts';
import { ContextualTargets, keepSelectedTargets } from './internal-link-targets.ts';
import { linkUrl } from './internal-link-url.ts';
import { searchSignals } from './internal-link-search.ts';
import { selectLinkPages, type PageSignal } from './internal-link-selection.ts';
import { readFactsOnce, rowsWithFacts } from './facts-sql.ts';
import { loadCrawl, pageAuditsSql } from './reads/crawl.ts';

export type LinkScope = { workspaceId: string; projectId: string };
const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

async function contextualInbound(db: Database, scope: LinkScope, crawlId: string) {
  const rows = await db
    .selectFrom('site_page_link_metrics')
    .select(['site_url_id', 'main_content_inbound_count'])
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('crawl_id', '=', crawlId)
    .orderBy('created_at')
    .execute();
  return new Map(rows.map((row) => [row.site_url_id, row.main_content_inbound_count]));
}

function eligibleAnalyses(
  db: Database,
  scope: LinkScope,
  crawl: Awaited<ReturnType<typeof loadCrawl>>,
) {
  return db
    .selectFrom('site_page_analyses as analysis')
    .innerJoin('site_fetch_artifacts as artifact', 'artifact.id', 'analysis.artifact_id')
    .innerJoin('site_urls as url', 'url.id', 'analysis.site_url_id')
    .where('analysis.workspace_id', '=', scope.workspaceId)
    .where('analysis.project_id', '=', scope.projectId)
    .where(
      'analysis.id',
      'in',
      sql<string>`(select v.analysis_id from (${pageAuditsSql(crawl)}) v)`,
    )
    .where('artifact.workspace_id', '=', scope.workspaceId)
    .where('url.workspace_id', '=', scope.workspaceId)
    .where('url.project_id', '=', scope.projectId)
    .where('analysis.finalized_at', 'is not', null)
    .where(sql<boolean>`artifact.normalized_facts #>> '{extraction,state}' = 'available'`);
}

const signalFacts = readFactsOnce(
  'artifact.normalized_facts',
  (facts) => sql<{ body_chars: number | null }>`jsonb_build_object(
    'body_chars', length(${facts}->>'primary_content_text'))`,
);

async function pageSignals(db: Database, scope: LinkScope, crawlId: string) {
  const crawl = await loadCrawl(db, scope.workspaceId, crawlId);
  const [rows, inbound, search] = await Promise.all([
    eligibleAnalyses(db, scope, crawl)
      .select([
        'analysis.id',
        'analysis.site_url_id',
        'analysis.main_content_indexable',
        'analysis.page_kind',
        'artifact.final_url',
        'url.normalized_url',
      ])
      .select(signalFacts.as('facts'))
      .orderBy(
        sql`analysis.page_kind = any(${[...policy.internal_links.excluded_page_kinds]}::text[])`,
      )
      .orderBy(sql`analysis.main_content_indexable desc nulls last`)
      .orderBy('url.normalized_url')
      .execute(),
    contextualInbound(db, scope, crawlId),
    searchSignals(db, scope),
  ]);
  const urls = new Set<string>();
  const signals: (PageSignal & { site_url_id: string })[] = [];
  let duplicates = 0;
  for (const row of rows) {
    const url = linkUrl(row.final_url || row.normalized_url, row.normalized_url);
    if (!url || urls.has(url)) {
      duplicates += 1;
      continue;
    }
    urls.add(url);
    signals.push({
      analysis_id: row.id,
      site_url_id: row.site_url_id,
      url,
      page_kind: row.page_kind,
      indexable: row.main_content_indexable,
      inbound: inbound.get(row.site_url_id) ?? null,
      body_chars: Number(row.facts.body_chars ?? 0),
      search: search.pages.get(row.site_url_id) ?? null,
    });
  }
  return { crawl, signals, duplicates, inbound, search };
}

const linkPageFacts = (facts: RawBuilder<unknown>) => sql`jsonb_build_object(
    'title', ${facts} -> 'title',
    'headings', jsonb_build_object('h1_texts', ${facts} -> 'headings' -> 'h1_texts'),
    'meta_description', ${facts} -> 'meta_description',
    'primary_content_text', ${facts} -> 'primary_content_text',
    'primary_heading_outline', ${facts} -> 'primary_heading_outline',
    'links', jsonb_build_object('anchors', ${facts} -> 'links' -> 'anchors',
      'anchors_truncated', ${facts} -> 'links' -> 'anchors_truncated'),
    'extraction', jsonb_build_object('truncated', ${facts} -> 'extraction' -> 'truncated'),
    'extractor_version', ${facts} -> 'extractor_version',
    'hreflang_alternates', ${facts} -> 'hreflang_alternates',
    'accessibility', jsonb_build_object(
      'document_language', ${facts} -> 'accessibility' -> 'document_language'))`;

function withdrawCutSources(pages: InternalLinkPage[], cut: ReadonlySet<string>) {
  const unread = pages.filter((page) => page.links_complete && cut.has(page.analysis_id));
  for (const page of unread) page.links_complete = false;
  return unread.length;
}

export async function loadLinkPages(db: Database, scope: LinkScope, crawlId: string) {
  const { crawl, signals, duplicates, inbound, search } = await pageSignals(db, scope, crawlId);
  const chosen = selectLinkPages(signals);
  const ids = chosen.pages.map((page) => page.analysis_id);
  const rows = ids.length
    ? await eligibleAnalyses(db, scope, crawl)
        .select(['analysis.id', 'analysis.artifact_id', 'analysis.site_url_id'])
        .where('analysis.id', 'in', ids)
        .execute()
    : [];
  const byId = new Map(rows.map((row) => [row.id, row]));
  const pages: InternalLinkPage[] = [];
  const context: Record<string, LinkContext> = {};
  const selected = chosen.pages.flatMap((signal) => {
    const row = byId.get(signal.analysis_id);
    return row ? [{ ...row, signal }] : [];
  });
  const contextual = new ContextualTargets();
  const cut = new Set<string>();
  const read = rowsWithFacts(db, {
    workspaceId: scope.workspaceId,
    rows: selected,
    build: linkPageFacts,
  });
  for await (const { row, facts: stored } of read) {
    const { signal } = row;
    const facts = record(stored);
    const sourceText = facts.primary_content_text;
    const headings = Array.isArray(facts.primary_heading_outline)
      ? facts.primary_heading_outline.map((heading) => text(record(heading).text))
      : [];
    const linked = await contextual.read(facts, signal.url);
    if (linked.cut) cut.add(row.id);
    pages.push(
      internalLinkPageSchema.parse({
        analysis_id: row.id,
        artifact_id: row.artifact_id,
        site_url_id: row.site_url_id,
        url: signal.url,
        title: text(facts.title),
        h1: text(strings(record(facts.headings).h1_texts)[0]),
        description: text(facts.meta_description),
        excerpt: plainText(text(sourceText)).slice(0, policy.internal_links.max_excerpt_chars),
        source_passages:
          typeof sourceText === 'string' ? sourcePassages(sourceText, headings) : null,
        page_kind: signal.page_kind,
        contextual_inbound: inbound.get(row.site_url_id) ?? null,
        contextual_targets: linked.targets,
        links_complete:
          record(facts.links).anchors_truncated === false &&
          record(facts.extraction).truncated !== true,
        eligible_target: signal.indexable === true,
        extractor_version: text(facts.extractor_version),
      }),
    );
    context[row.id] = {
      twins: (Array.isArray(facts.hreflang_alternates) ? facts.hreflang_alternates : [])
        .map((alternate) => linkUrl(text(record(alternate).url), signal.url))
        .filter((url): url is string => url !== null),
      language: text(record(facts.accessibility).document_language),
      queries: signal.search?.queries ?? [],
    };
  }
  const unreadSources = withdrawCutSources(
    pages,
    new Set([...cut, ...(await keepSelectedTargets(pages, context))]),
  );
  const excluded = {
    ...chosen.counts.excluded,
    ...(duplicates ? { duplicate_url: duplicates } : {}),
  };
  return {
    pages,
    context,
    unreadSources,
    omittedPages: Math.max(0, signals.length + duplicates - pages.length),
    selection: {
      eligible: signals.length + duplicates,
      selected: pages.length,
      excluded,
      search_console: search.state,
      pages_with_search: chosen.pages.filter((page) => page.search).length,
    },
  };
}
