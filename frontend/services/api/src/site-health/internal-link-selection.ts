import { policy } from '../config.ts';
import { pathLocale } from './internal-link-locale.ts';
import type { SearchSignal } from './internal-link-search.ts';

const limits = policy.internal_links;
const rules = limits.selection;
const utility = Object.entries(rules.utility_segments).map(
  ([reason, pattern]) => [`utility_${reason}`, new RegExp(pattern, 'iu')] as const,
);
const filterParams = new Set<string>(rules.filter_params);
const excludedKinds = new Set<string>(limits.excluded_page_kinds);
const kindWeights: Record<string, number> = rules.kind_weights;

export type PageSignal = {
  analysis_id: string;
  url: string;
  page_kind: string;
  indexable: boolean | null;
  inbound: number | null;
  body_chars: number;
  search: SearchSignal | null;
};

function exclusion(page: Pick<PageSignal, 'url' | 'page_kind'>): string | null {
  if (excludedKinds.has(page.page_kind)) return 'excluded_kind';
  const url = new URL(page.url);
  if ([...url.searchParams.keys()].some((name) => filterParams.has(name.toLowerCase())))
    return 'utility_filter';
  const segments = url.pathname.split('/').filter(Boolean);
  for (const [reason, pattern] of utility)
    if (segments.some((segment) => pattern.test(segment))) return reason;
  return null;
}

function inboundWeight(inbound: number | null) {
  if (inbound === null) return rules.unknown_inbound_weight;
  return rules.inbound_weights.find((step) => inbound <= step.at_most)?.weight ?? 0;
}

const isSource = (page: PageSignal) => page.body_chars >= rules.min_source_chars;

function searchWeight(search: PageSignal['search']) {
  const { from, to } = rules.search_position;
  return search && search.impressions > 0 && search.position !== null
    ? Number(search.position >= from && search.position <= to) * rules.search_weight
    : 0;
}

function pageValue(page: PageSignal): number {
  const target =
    page.indexable === true
      ? (kindWeights[page.page_kind] ?? rules.default_kind_weight) +
        inboundWeight(page.inbound) +
        searchWeight(page.search)
      : 0;
  return target + (isSource(page) ? rules.source_weight : 0);
}

function allocate(sizes: Map<string, number>, limit: number) {
  let chosen = [...sizes];
  const total = () => chosen.reduce((sum, [, size]) => sum + size, 0);
  if (total() <= limit) return new Map(chosen);
  for (;;) {
    const size = total();
    const kept = chosen.filter(
      ([, pages]) => Math.floor((limit * pages) / size) >= rules.min_locale_pages,
    );
    if (!kept.length || kept.length === chosen.length) break;
    chosen = kept;
  }
  const size = total();
  const shares = chosen.map(([key, pages]) => ({ key, pages, exact: (limit * pages) / size }));
  const quota = new Map(shares.map((share) => [share.key, Math.floor(share.exact)]));
  let spare = limit - shares.reduce((sum, share) => sum + Math.floor(share.exact), 0);
  const byRemainder = shares.toSorted(
    (a, b) => (b.exact % 1) - (a.exact % 1) || a.key.localeCompare(b.key),
  );
  for (const share of byRemainder) {
    const taken = quota.get(share.key) ?? 0;
    if (spare > 0 && taken < share.pages) {
      quota.set(share.key, taken + 1);
      spare -= 1;
    }
  }
  return quota;
}

export function selectLinkPages(rows: PageSignal[], limit = limits.max_pages) {
  const excluded: Record<string, number> = {};
  const count = (reason: string, pages = 1) => {
    if (pages) excluded[reason] = (excluded[reason] ?? 0) + pages;
  };
  const scored: { page: PageSignal; value: number }[] = [];
  for (const page of rows) {
    const reason = exclusion(page);
    const value = pageValue(page);
    if (reason) count(reason);
    else if (page.indexable !== true && !isSource(page)) count('no_link_role');
    else scored.push({ page, value });
  }
  const order = (a: (typeof scored)[number], b: (typeof scored)[number]) =>
    b.value - a.value || a.page.url.localeCompare(b.page.url);
  const groups = Map.groupBy(scored.toSorted(order), ({ page }) => pathLocale(page.url));
  const quota = allocate(new Map([...groups].map(([key, items]) => [key, items.length])), limit);
  const selected: (typeof scored)[number][] = [];
  for (const [locale, items] of groups) {
    const take = quota.get(locale);
    if (take === undefined) {
      count('small_locale', items.length);
      continue;
    }
    selected.push(...items.slice(0, take));
    count('over_limit', Math.max(0, items.length - take));
  }
  const kept = selected.toSorted(order);
  return {
    pages: kept.map(({ page }) => page),
    counts: { eligible: rows.length, selected: kept.length, excluded },
  };
}
