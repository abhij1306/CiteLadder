import { policy } from '../config.ts';
import { compareText } from '../text-order.ts';
import { onlyOf } from '../lists.ts';
import { canonicalUrl as canonical } from './url-identity.ts';
import { AnchorIndex, anchorDiagnostics, keptDiagnostics } from './link-anchors.ts';
import { SharedBudget } from './shared-budget.ts';
import {
  FOLLOW,
  LINK_STRIDE,
  LinkCompactor,
  MAIN,
  NOFOLLOW,
  REL_TOKENS,
  type CompactLinks,
  type CompactPage,
  type LinkPage,
} from './link-compact.ts';
import { EdgeColumns, type LinkEdges } from './link-edges.ts';

type Draft = {
  target: number;
  url: number;
  count: number;
  flags: number;
  weights: number[];
  anchors: number[];
};
const p = policy.site_health.link_metrics;
const at = (values: ArrayLike<number>, index: number) => values[index] ?? 0;

function pageAt(pages: CompactPage[], index: number) {
  const page = pages[index];
  if (!page) throw new Error(`Link graph has no page ${index}`);
  return page;
}
function aliasesFor(pages: CompactPage[]) {
  const result = new Map<string, number>();
  pages.forEach((page, index) => {
    const url = canonical(page.url);
    if (url) result.set(url, index);
  });
  const claims = new Map<string, Set<number>>();
  pages.forEach((page, index) => {
    for (const raw of [page.finalUrl, ...page.aliases]) {
      const url = canonical(raw);
      if (!url || result.has(url)) continue;
      const owners = claims.get(url) ?? new Set<number>();
      owners.add(index);
      claims.set(url, owners);
    }
  });
  for (const [url, owners] of claims) {
    const owner = onlyOf(owners);
    if (owner !== undefined) result.set(url, owner);
  }
  return result;
}
function linkWeight(flags: number) {
  const main = (flags & MAIN) !== 0;
  const follow = (flags & NOFOLLOW) === 0;
  const row = p.edge_weights.find((entry) => entry.main === main && entry.follow === follow);
  if (!row) throw new Error('Link metrics policy has no weight for this link kind');
  return row.weight;
}
function edgeWeight(weights: number[]) {
  const [strongest, ...repeated] = [...weights].sort((a, b) => b - a);
  if (strongest === undefined) throw new Error('Expected a link edge with at least one anchor');
  return strongest + p.repeated_anchor_factor * repeated.reduce((sum, value) => sum + value, 0);
}
function pageDrafts(page: CompactPage, names: EdgeColumns, aliases: Map<string, number>) {
  const merged = new Map<string | number, Draft>();
  const { links } = page;
  for (let index = 0; index < links.length; index += LINK_STRIDE) {
    const url = at(links, index);
    const flags = at(links, index + 1);
    const target = aliases.get(names.text(url)) ?? -1;
    const key = target >= 0 ? target : names.text(url);
    const draft = merged.get(key) ?? { target, url, count: 0, flags: 0, weights: [], anchors: [] };
    draft.count += 1;
    draft.flags |= flags;
    draft.weights.push(linkWeight(flags));
    if (at(links, index + 2) >= 0) draft.anchors.push(at(links, index + 2), at(links, index + 3));
    merged.set(key, draft);
  }
  const url = (draft: Draft) => names.urlOf(draft.target, draft.url);
  return [...merged.values()].sort((a, b) => compareText(url(a), url(b)));
}
function buildEdges(links: CompactLinks, aliases: Map<string, number>, nodes: string[]) {
  const names = new EdgeColumns(links, nodes);
  links.pages.forEach((page, source) => {
    names.startPage();
    for (const draft of pageDrafts(page, names, aliases))
      names.push({ ...draft, source, weight: edgeWeight(draft.weights) });
  });
  return names.finish();
}
function reachable(home: number | undefined, edges: LinkEdges) {
  if (home === undefined) return null;
  const seen = new Set([home]);
  for (const current of seen)
    for (const edge of edges.outgoing(current))
      if (edges.has(edge, FOLLOW) && edges.target(edge) >= 0) seen.add(edges.target(edge));
  return seen;
}
function linkedTotals(pageCount: number, edges: LinkEdges) {
  const totals = new Float64Array(pageCount);
  const linked = new Uint8Array(pageCount);
  for (let page = 0; page < pageCount; page += 1)
    for (const edge of edges.outgoing(page))
      if (edges.target(edge) >= 0) {
        totals[page] = at(totals, page) + edges.weight(edge);
        linked[page] = 1;
      }
  return { totals, linked };
}
function authorityStep(
  edges: LinkEdges,
  { totals, linked }: ReturnType<typeof linkedTotals>,
  shares: Float64Array,
) {
  const damping = p.damping_factor;
  const pageCount = shares.length;
  let dangling = 0;
  for (let page = 0; page < pageCount; page += 1) if (!linked[page]) dangling += at(shares, page);
  const next = new Float64Array(pageCount).fill((1 - damping + damping * dangling) / pageCount);
  for (let page = 0; page < pageCount; page += 1)
    for (const edge of edges.outgoing(page)) {
      const target = edges.target(edge);
      if (target < 0) continue;
      next[target] =
        at(next, target) + (damping * at(shares, page) * edges.weight(edge)) / at(totals, page);
    }
  let total = 0;
  for (const value of next) total += value;
  for (let page = 0; page < pageCount; page += 1) next[page] = at(next, page) / total;
  return next;
}
function authority(pageCount: number, edges: LinkEdges) {
  const totals = linkedTotals(pageCount, edges);
  let shares = new Float64Array(pageCount).fill(1 / pageCount);
  for (let i = 0; i < p.max_iterations && pageCount; i += 1) {
    const next = authorityStep(edges, totals, shares);
    let delta = 0;
    for (let page = 0; page < pageCount; page += 1)
      delta += Math.abs(at(shares, page) - at(next, page));
    shares = next;
    if (delta <= p.convergence_epsilon) break;
  }
  return shares;
}
function relOf(flags: number) {
  return REL_TOKENS.filter(([, bit]) => flags & bit)
    .map(([token]) => token)
    .sort(compareText);
}
function neighbours(
  list: number[],
  context: { edges: LinkEdges; pages: CompactPage[]; inbound: boolean },
  limit: number,
) {
  const { edges, pages, inbound } = context;
  const url = (edge: number) =>
    inbound ? pageAt(pages, edges.source(edge)).url : edges.targetUrl(edge);
  const id = (edge: number) => {
    const page = inbound ? edges.source(edge) : edges.target(edge);
    return page >= 0 ? pageAt(pages, page).id : null;
  };
  const main = (edge: number) => edges.has(edge, MAIN);
  return [...list]
    .sort(
      (a, b) =>
        edges.count(b) - edges.count(a) ||
        Number(main(b)) - Number(main(a)) ||
        compareText(url(a), url(b)) ||
        compareText(id(a) ?? '', id(b) ?? ''),
    )
    .slice(0, Math.max(0, limit))
    .map((edge) => ({
      site_url_id: id(edge),
      url: url(edge),
      anchor_count: edges.count(edge),
      main_content: main(edge),
      nofollow: edges.has(edge, NOFOLLOW),
      rel: relOf(edges.flags(edge)),
    }));
}
function authorityRanks(pages: CompactPage[], shares: Float64Array) {
  const ranks = new Int32Array(pages.length);
  pages
    .map((_, index) => index)
    .sort(
      (a, b) =>
        at(shares, b) - at(shares, a) || compareText(pageAt(pages, a).id, pageAt(pages, b).id),
    )
    .forEach((page, index) => {
      ranks[page] = index + 1;
    });
  return ranks;
}
function sourceArtifacts(page: CompactPage, pages: CompactPage[], ends: number[]) {
  return [...new Set([page.artifactId, ...ends.map((end) => pageAt(pages, end).artifactId)])].sort(
    compareText,
  );
}
function* linkMetricsOf(links: CompactLinks, homeUrl: string, limit: number) {
  const pages = [...links.pages].sort((a, b) => compareText(a.id, b.id));
  const aliases = aliasesFor(pages);
  const nodes = pages.map((page) => canonical(page.url) ?? page.url);
  const edges = buildEdges({ strings: links.strings, pages }, aliases, nodes);
  const fromHome = reachable(aliases.get(canonical(homeUrl) ?? ''), edges);
  const shares = authority(pages.length, edges);
  const ranks = authorityRanks(pages, shares);
  const anchors = new AnchorIndex(edges);
  const count = (list: number[], flag: number) =>
    list.filter((edge) => edges.has(edge, flag)).length;
  for (const [index, page] of pages.entries()) {
    const outs = edges.outgoing(index);
    const ins = edges.inbound(index);
    const ends = [
      ...ins.map((edge) => edges.source(edge)),
      ...outs.map((edge) => edges.target(edge)).filter((target) => target >= 0),
    ];
    yield {
      site_url_id: page.id,
      inbound_count: ins.length,
      outbound_count: outs.length,
      main_content_inbound_count: count(ins, MAIN),
      main_content_outbound_count: count(outs, MAIN),
      nofollow_inbound_count: count(ins, NOFOLLOW),
      reachable_from_home: fromHome ? fromHome.has(index) : null,
      source_page_count: pages.length,
      authority_share: at(shares, index),
      authority_rank: at(ranks, index),
      top_inbound: neighbours(ins, { edges, pages, inbound: true }, limit),
      top_outbound: neighbours(outs, { edges, pages, inbound: false }, limit),
      source_artifact_ids: sourceArtifacts(page, pages, ends),
      anchor_diagnostics: anchorDiagnostics(outs, { edges, pages }, anchors),
    };
  }
}
export async function buildLinkMetrics(
  input: LinkPage[],
  homeUrl: string,
  limit = p.top_neighbour_limit,
) {
  const compactor = new LinkCompactor();
  for (const page of input) await compactor.add(page); // NOSONAR
  return [...linkMetricsOf(compactor.result(), homeUrl, limit)];
}
type StoredLinkMetric = ReturnType<typeof stored>;
const stored = (
  metric: Awaited<ReturnType<typeof buildLinkMetrics>>[number],
  budget: SharedBudget,
) => {
  const { rows, counts } = keptDiagnostics(metric.anchor_diagnostics, budget);
  return {
    ...metric,
    anchor_diagnostics: JSON.stringify(rows),
    anchor_diagnostic_counts: counts && JSON.stringify(counts),
    top_inbound: JSON.stringify(metric.top_inbound),
    top_outbound: JSON.stringify(metric.top_outbound),
  };
};
export function encodedLinkMetrics(links: CompactLinks, homeUrl: string) {
  const encoder = new TextEncoder();
  const budget = new SharedBudget(p.diagnostic_crawl_bytes, links.pages.length);
  const chunks: Uint8Array<ArrayBuffer>[] = [];
  let lines: string[] = [];
  let chars = 0;
  const flush = () => {
    if (lines.length) chunks.push(encoder.encode(lines.join('')));
    lines = [];
    chars = 0;
  };
  for (const metric of linkMetricsOf(links, homeUrl, p.top_neighbour_limit)) {
    const line = `${JSON.stringify(stored(metric, budget))}\n`;
    lines.push(line);
    chars += line.length;
    if (chars >= p.encoded_chunk_chars) flush();
  }
  flush();
  return chunks;
}
export function* decodedLinkMetrics(chunks: readonly Uint8Array[]): Generator<StoredLinkMetric> {
  const decoder = new TextDecoder();
  for (const bytes of chunks)
    for (let start = 0; start < bytes.length;) {
      const end = bytes.indexOf(10, start);
      const metric: StoredLinkMetric = JSON.parse(decoder.decode(bytes.subarray(start, end)));
      yield metric;
      start = end + 1;
    }
}
