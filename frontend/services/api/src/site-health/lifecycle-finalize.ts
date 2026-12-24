import { sql, type RawBuilder } from 'kysely';
import { anchorListsSql, rowsWithFacts } from './facts-sql.ts';
import { policy } from '../config.ts';
import { readWithoutRowLoops, type Database } from '../db/database.ts';
import { forEachYielding } from '../event-loop.ts';
import { record } from '../db/json.ts';
import { groupBy, onlyOf } from '../lists.ts';
import { compareText, scalarText } from '../text-order.ts';
import {
  contentFingerprint,
  duplicateContent,
  duplicateMatches,
  type DuplicateComparison,
  type NotCompared,
  type Fingerprint,
} from './analysis/duplicate-content.ts';
import {
  canonicalDeclarations,
  finalizeEvaluation,
  hreflangConflict,
  sitemapOrphan,
  sitemapPresent,
  sitemapValid,
} from './analysis/finalize.ts';
import { isGenericItemLabel } from './analysis/copy.ts';
import type { RuleEvaluation } from './analysis/rules.ts';
import { crawlCoverage } from './coverage.ts';
import { linkTargetUrl } from './discovery-links.ts';
import { pageAnchors } from './link-compact.ts';
import {
  canonicalResolution,
  fetchResolutions,
  linkRedirects,
  redirectChains,
  resolutionSet,
  sitewideLinks,
  sitewideTargets,
  type CanonicalTarget,
  type LinkingPage,
  type Resolution,
} from './resolution-evidence.ts';
import type { Crawl } from './site-task.ts';
import { hardExcluded } from './url-admission.ts';
import { canonicalUrl, canonicalIdentity } from './url-identity.ts';

type Facts = Record<string, unknown>;
type Alternates = Map<string, ReadonlySet<number>>;

class UrlTable {
  readonly urls: string[] = [];
  readonly #index = new Map<string, number>();
  chars = 0;
  indexOf(value: string | null) {
    return this.#index.get(value ?? '') ?? -1;
  }
  encode(values: readonly string[]) {
    return Uint32Array.from(values, (value) => {
      let index = this.#index.get(value);
      if (index === undefined) {
        index = this.urls.length;
        this.chars += value.length;
        this.urls.push(value);
        this.#index.set(value, index);
      }
      return index;
    });
  }
  *values(indices: Uint32Array) {
    for (const index of indices) yield this.urls[index]!;
  }
  decode(indices: Uint32Array) {
    return Array.from(indices, (index) => this.urls[index]!);
  }
}
const settings = policy.site_health.crawl.finalize;
const LINK_LIMIT = 'link_evidence_limit';
const HREFLANG_RULE = 'technical.hreflang_conflict';
const PAGE_LINK_RULES = ['technical.broken_internal_link', 'technical.internal_link_redirect'];
const SITEWIDE_LINK_RULES = ['technical.sitewide_broken_link', 'technical.sitewide_link_redirect'];

const sorted = (values: Iterable<string>) => [...new Set(values)].sort(compareText);

async function internalTargets(finalUrl: string, facts: Facts, signal: AbortSignal | undefined) {
  const result = new Set<string>();
  const link = ({ anchor }: ReturnType<typeof pageAnchors>[number]) => {
    if (!anchor.is_internal) return;
    const url = linkTargetUrl(scalarText(anchor.url), finalUrl);
    if (url && !hardExcluded(new URL(url))) result.add(url);
  };
  await forEachYielding(pageAnchors(facts), link, signal);
  return sorted(result);
}
function unobservedReason(facts: Facts) {
  const extraction = record(facts.extraction);
  if (extraction.state !== 'unavailable') return null;
  return scalarText(extraction.reason) || 'content_unobserved';
}
function unobservedLinks(facts: Facts, links: string[]) {
  const reason = unobservedReason(facts);
  return links.length || !reason ? null : uncheckedLinks(PAGE_LINK_RULES, reason);
}
function uncheckedLinks(rules: readonly string[], reason: string) {
  return rules.map((rule) =>
    finalizeEvaluation(rule, 'unknown', {
      reason,
      total_count: 0,
      checked_count: 0,
    }),
  );
}
const alternatesOf = (facts: Facts) =>
  Array.isArray(facts.hreflang_alternates)
    ? facts.hreflang_alternates.map((alternate) => scalarText(record(alternate).url))
    : [];

function hreflang(
  source: string | null,
  page: Pick<Analyzed, 'alternates' | 'alternateTargets'>,
  context: { pages: Alternates; table: UrlTable; resolutions: Map<string, Resolution> },
) {
  const { pages, table, resolutions } = context;
  const declared = source ? table.decode(page.alternates) : [];
  const targets = table.decode(page.alternateTargets);
  const own = table.indexOf(source);
  const counts = { checked: 0, unchecked: 0, limited: 0 };
  const missing = new Set<string>();
  for (const [index, raw] of declared.entries()) {
    const target = targets[index];
    if (target === source) continue;
    const returns = target ? pages.get(target) : undefined;
    if (target && resolutions.get(target)?.status === 429) counts.limited++;
    if (!target || !returns || resolutions.get(target)?.status === 429) {
      counts.unchecked++;
      continue;
    }
    counts.checked++;
    if (!returns.has(own)) missing.add(raw);
  }
  return hreflangConflict({
    alternateCount: declared.length,
    checkedCount: counts.checked,
    uncheckedCount: counts.unchecked,
    missingReturnTags: [...missing],
    rateLimitedCount: counts.limited,
  });
}

function declaredCanonical(finalUrl: string, facts: Facts) {
  const unique = [...new Set(canonicalDeclarations(facts).map((value) => value.trim()))];
  const only = onlyOf(unique.filter(Boolean));
  return only === undefined ? null : canonicalUrl(only, finalUrl);
}

const LISTING_KINDS = new Set<unknown>(
  policy.site_health.page_analysis.rules.duplicate_content.listing_page_kinds,
);
const cardsIn = (value: unknown) =>
  (Array.isArray(value) ? value : [])
    .map(record)
    .map((card) => ({ title: scalarText(card.title).trim(), url: scalarText(card.url).trim() }))
    .filter((card) => card.title || card.url);

function listedItems(facts: Facts) {
  const { product_cards: products, category_links: categories } = record(facts.commerce);
  const sold = [...cardsIn(products), ...cardsIn(categories)];
  const items = sold.length
    ? sold
    : cardsIn(record(record(record(facts.entity).listing).collection_evidence).items);
  const titles = groupBy(items, (item) => item.title.toLowerCase());
  return items.map(({ title, url }) => {
    const names =
      title && !isGenericItemLabel(title) && titles.get(title.toLowerCase())?.length === 1;
    return names ? title : `${title} ${url}`;
  });
}

function comparedText(facts: Facts) {
  const own = scalarText(facts.primary_content_text);
  const cardLists = Number(record(record(facts.entity).region).card_list_count ?? 0);
  if (!LISTING_KINDS.has(facts.page_kind) || cardLists === 0) return own;
  const items = listedItems(facts);
  return items.length ? [own, ...items].join(' ') : null;
}

function duplicateCandidate(
  url: string | null,
  finalUrl: string,
  facts: Facts,
): Fingerprint | NotCompared {
  const excluded = (reason: string): NotCompared => ({ kind: 'excluded', reason });
  if (!url) return excluded('insufficient_evidence');
  if (!facts.has_html) return excluded('no_html');
  const status = Number(record(facts.delivery).status_code);
  if (!(status >= 200 && status < 300)) return excluded('unsuccessful_response');
  if (record(facts.robots).noindex === true) return excluded('intentional_non_indexing');
  const canonical = declaredCanonical(finalUrl, facts);
  if (canonical && canonical !== url) return excluded('canonicalized_elsewhere');
  const unobserved = unobservedReason(facts);
  if (unobserved) return { kind: 'unobserved', reason: unobserved };
  const compared = comparedText(facts);
  if (compared === null) return { kind: 'unobserved', reason: 'listing_items_unobserved' };
  return contentFingerprint(compared) ?? excluded('thin_content');
}

async function analyzedPage(
  { finalUrl, facts }: { finalUrl: string; facts: Facts },
  table: UrlTable,
  signal: AbortSignal | undefined,
) {
  const url = canonicalUrl(finalUrl);
  const linksRead = table.chars <= settings.max_link_chars;
  const links = linksRead ? await internalTargets(finalUrl, facts, signal) : [];
  const alternates = linksRead ? alternatesOf(facts) : [];
  const alternateTargets = alternates.map((raw) => canonicalUrl(raw) ?? '');
  return {
    finalUrl,
    url,
    title: scalarText(facts.title),
    declarations: canonicalDeclarations(facts),
    alternates: table.encode(alternates),
    alternateTargets: table.encode(alternateTargets),
    returns: new Set(table.encode(alternateTargets.filter(Boolean))),
    target: {
      noindex: record(facts.robots).noindex === true,
      canonical: declaredCanonical(finalUrl, facts),
    } satisfies CanonicalTarget,
    links: table.encode(links),
    linksRead,
    unobserved: unobservedLinks(facts, links),
    candidate: duplicateCandidate(url, finalUrl, facts),
  };
}

const ruleFacts = (facts: RawBuilder<unknown>) => sql`jsonb_build_object(
    'title', ${facts} -> 'title',
    'canonical_declarations', ${facts} -> 'canonical_declarations',
    'canonical_url', ${facts} -> 'canonical_url',
    'robots', ${facts} -> 'robots',
    'hreflang_alternates', ${facts} -> 'hreflang_alternates',
    'links', ${anchorListsSql(facts)},
    'extraction', ${facts} -> 'extraction',
    'has_html', ${facts} -> 'has_html',
    'delivery', jsonb_build_object('status_code', ${facts} -> 'delivery' -> 'status_code'),
    'primary_content_text', ${facts} -> 'primary_content_text',
    'entity', jsonb_build_object(
      'region', ${facts} -> 'entity' -> 'region',
      'listing', jsonb_build_object('collection_evidence', jsonb_build_object(
        'items', ${facts} -> 'entity' -> 'listing' -> 'collection_evidence' -> 'items'))),
    'commerce', jsonb_build_object(
      'product_cards', ${facts} -> 'commerce' -> 'product_cards',
      'category_links', ${facts} -> 'commerce' -> 'category_links'))`;

function currentAfter(db: Database, crawl: Crawl, after: string | null, context: boolean) {
  return db
    .selectFrom('site_page_analyses as p')
    .innerJoin('site_urls as u', (join) =>
      join
        .onRef('u.id', '=', 'p.site_url_id')
        .onRef('u.workspace_id', '=', 'p.workspace_id')
        .onRef('u.project_id', '=', 'p.project_id'),
    )
    .leftJoin('site_fetch_artifacts as a', (join) =>
      join
        .onRef('a.id', '=', 'p.artifact_id')
        .onRef('a.workspace_id', '=', 'p.workspace_id')
        .onRef('a.crawl_id', '=', 'p.crawl_id'),
    )
    .select([
      'p.id',
      'p.site_url_id',
      'p.artifact_id',
      'p.page_kind',
      'u.url_hash',
      'u.normalized_url',
      'a.final_url',
      sql<boolean>`p.finalized_at is null`.as('pending'),
      sql<boolean>`p.status = 'completed'`.as('completed'),
    ])
    .where('p.workspace_id', '=', crawl.workspace_id)
    .where('p.project_id', '=', crawl.project_id)
    .where('p.crawl_id', '=', crawl.id)
    .where('p.is_current', '=', true)
    .$if(!context, (query) => query.where('p.finalized_at', 'is', null))
    .$if(after !== null, (query) => query.where('p.id', '>', after ?? ''))
    .orderBy('p.id')
    .limit(settings.read_pages)
    .execute();
}

type Current = Awaited<ReturnType<typeof currentAfter>>[number];
type Analyzed = Omit<Current, 'completed' | 'final_url'> & Awaited<ReturnType<typeof analyzedPage>>;

function duplicateComparisons(pages: Analyzed[]) {
  const fingerprints = new Map<string, Fingerprint>();
  const excluded = new Map<string, NotCompared>();
  for (const page of pages) {
    const url = page.url;
    if (!url || fingerprints.has(url) || excluded.has(url)) continue;
    if ('reason' in page.candidate) excluded.set(url, page.candidate);
    else fingerprints.set(url, page.candidate);
  }
  const matches = duplicateMatches(fingerprints);
  return (url: string | null): DuplicateComparison => {
    const fingerprint = url ? fingerprints.get(url) : undefined;
    if (!url || !fingerprint)
      return (url && excluded.get(url)) || { kind: 'excluded', reason: 'insufficient_evidence' };
    return {
      kind: 'compared',
      words: fingerprint.words,
      compared: fingerprints.size - 1,
      matches: matches(url),
    };
  };
}

async function sitemapObservations(db: Database, crawl: Crawl) {
  const rows = await db
    .selectFrom('site_sitemap_entries as e')
    .select('e.listed_url')
    .where('e.workspace_id', '=', crawl.workspace_id)
    .where('e.project_id', '=', crawl.project_id)
    .where('e.crawl_id', '=', crawl.id)
    .where(({ exists, selectFrom }) =>
      exists(
        selectFrom('site_crawl_tasks as t')
          .select('t.id')
          .whereRef('t.workspace_id', '=', 'e.workspace_id')
          .whereRef('t.crawl_id', '=', 'e.crawl_id')
          .whereRef('t.site_url_id', '=', 'e.site_url_id')
          .where('t.task_kind', '=', 'analyze'),
      ),
    )
    .execute();
  return rows.map((row) => row.listed_url);
}

async function rootEvaluations(
  db: Database,
  crawl: Crawl,
  { linked, linksRead }: { linked: Set<string>; linksRead: boolean },
  resolutions: Map<string, Resolution>,
) {
  const observed = await readWithoutRowLoops(db, (trx) => sitemapObservations(trx, crawl));
  const rootUrl = canonicalUrl(crawl.root_url);
  const targets = sorted(observed.map((url) => canonicalUrl(url)).filter((url) => url !== null));
  const orphans = [
    ...new Set(
      observed.filter((url) => {
        const canonical = canonicalUrl(url);
        return canonical && canonical !== rootUrl && !linked.has(canonical);
      }),
    ),
  ];
  const coverage = await crawlCoverage(db, crawl);
  const sitemap = {
    sampleMode: crawl.sample_mode,
    sitemap: record(record(crawl.site_facts).sitemap),
  };
  return [
    sitemapPresent(sitemap),
    sitemapValid(sitemap),
    sitemapOrphan(observed.length, orphans, linksRead ? coverage.state : 'partial'),
    resolutionSet(targets, resolutions, { sitemap: true }),
    redirectChains(resolutions),
  ];
}

function linkingPages(pages: Analyzed[], sitewide: ReadonlySet<string>, table: UrlTable) {
  const result = new Map<string, LinkingPage[]>();
  for (const page of pages)
    for (const target of table.values(page.links)) {
      if (!sitewide.has(target)) continue;
      const linking: LinkingPage = {
        siteUrlId: page.site_url_id,
        url: page.normalized_url,
        title: page.title,
        pageKind: page.page_kind,
        artifactId: page.artifact_id,
      };
      const list = result.get(target);
      if (list) list.push(linking);
      else result.set(target, [linking]);
    }
  for (const list of result.values())
    list.sort((a, b) => compareText(a.url, b.url) || compareText(a.siteUrlId, b.siteUrlId));
  return result;
}

const rootHashOf = (crawl: Crawl) => {
  const url = canonicalUrl(crawl.root_url);
  return url ? canonicalIdentity(url).hash : '';
};

type PrepareOptions = {
  crossPage: boolean;
  retiring: ReadonlySet<string>;
  signal?: AbortSignal;
};

async function readCurrent(db: Database, crawl: Crawl, options: PrepareOptions) {
  const rootHash = rootHashOf(crawl);
  const table = new UrlTable();
  const order: { id: string; root: boolean }[] = [];
  const analyzed: Analyzed[] = [];
  let after: string | null = null;
  let full = true;
  while (full) {
    const rows: Current[] = await readWithoutRowLoops(db, (trx) =>
      // NOSONAR
      currentAfter(trx, crawl, after, options.crossPage),
    );
    const kept = rows.filter((row) => !options.retiring.has(row.url_hash));
    for (const row of kept)
      if (row.pending) order.push({ id: row.id, root: row.url_hash === rootHash });
    const judged = options.crossPage ? kept.filter((row) => row.completed) : [];
    const read = rowsWithFacts(db, {
      workspaceId: crawl.workspace_id,
      rows: judged,
      build: ruleFacts,
    });
    for await (const { row, facts } of read) {
      const { completed: _completed, final_url: finalUrl, ...page } = row;
      if (facts !== null && finalUrl !== null)
        analyzed.push({
          ...page,
          ...(await analyzedPage(
            { finalUrl, facts: { ...record(facts), page_kind: page.page_kind } },
            table,
            options.signal,
          )),
        });
    }
    after = rows.at(-1)?.id ?? after;
    full = rows.length === settings.read_pages;
  }
  const pendingIds = [...order.filter((row) => row.root), ...order.filter((row) => !row.root)].map(
    (row) => row.id,
  );
  return { rootHash, pendingIds, analyzed, table };
}

export async function prepareFinalization(db: Database, crawl: Crawl, options: PrepareOptions) {
  const { rootHash, pendingIds, analyzed, table } = await readCurrent(db, crawl, options);
  if (!analyzed.length) return { pendingIds, judge: (_id: string): Judged | null => null };
  analyzed.sort((a, b) => compareText(a.artifact_id, b.artifact_id) || compareText(a.id, b.id));
  const resolutions = await fetchResolutions(db, crawl);
  const pages: Alternates = new Map();
  const canonicalTargets = new Map<string, CanonicalTarget>();
  for (const page of analyzed) {
    if (!page.url || canonicalTargets.has(page.url)) continue;
    pages.set(page.url, page.returns);
    canonicalTargets.set(page.url, page.target);
  }
  const duplicates = duplicateComparisons(analyzed);
  const linked = new Set<string>();
  const linksRead = analyzed.every((page) => page.linksRead);
  for (const page of analyzed) for (const url of table.values(page.links)) linked.add(url);
  const root = analyzed.find((page) => page.url_hash === rootHash);
  const sitewide = root
    ? sitewideTargets(analyzed.map((page) => table.values(page.links)))
    : new Set<string>();
  const rootExtras = root?.pending
    ? [
        ...(await rootEvaluations(db, crawl, { linked, linksRead }, resolutions)),
        ...(linksRead
          ? sitewideLinks(sitewide, linkingPages(analyzed, sitewide, table), resolutions)
          : uncheckedLinks(SITEWIDE_LINK_RULES, LINK_LIMIT)),
      ]
    : [];
  const byId = new Map(analyzed.filter((page) => page.pending).map((page) => [page.id, page]));
  const judge = (analysisId: string): Judged | null => {
    const page = byId.get(analysisId);
    if (!page) return null;
    const links = table.decode(page.links);
    const unobserved = linksRead ? page.unobserved : uncheckedLinks(PAGE_LINK_RULES, LINK_LIMIT);
    return {
      siteUrlId: page.site_url_id,
      artifactId: page.artifact_id,
      evaluations: [
        ...(linksRead
          ? [hreflang(page.url, page, { pages, table, resolutions })]
          : uncheckedLinks([HREFLANG_RULE], LINK_LIMIT)),
        canonicalResolution(page.declarations, page.finalUrl, resolutions, canonicalTargets),
        ...(unobserved ?? [
          resolutionSet(links, resolutions, { sitewide }),
          linkRedirects(links, resolutions, sitewide),
        ]),
        duplicateContent(duplicates(page.url)),
        ...(page === root ? rootExtras : []),
      ],
    };
  };
  return { pendingIds, judge };
}

export type Judged = {
  siteUrlId: string;
  artifactId: string;
  evaluations: RuleEvaluation[];
};

export type Finalization = Awaited<ReturnType<typeof prepareFinalization>>;
