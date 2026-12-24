import { policy } from '../config.ts';
import { compareText } from '../text-order.ts';
import { normalizedText as normalized, type CompactPage } from './link-compact.ts';
import type { LinkEdges } from './link-edges.ts';
import type { SharedBudget } from './shared-budget.ts';

const p = policy.site_health.link_metrics;
const stopWords = new Set(policy.content_differentiation.stop_words);
function tokens(text: string) {
  return new Set(
    normalized(text)
      .split(/[^a-z0-9]+/u)
      .filter((value) => value && !stopWords.has(value)),
  );
}
function coverage(terms: Set<string>, target: Set<string>) {
  if (!terms.size || !target.size) return null;
  return [...terms].filter((term) => target.has(term)).length / terms.size;
}
type Diagnostic = {
  kind: string;
  anchor_text: string;
  occurrences: number;
  destination_count: number;
  destinations: string[];
  regions: Set<string>;
  title_coverage: number | null;
  h1_coverage: number | null;
};
type TargetTokens = { title: Set<string>; h1: Set<string> };
export class AnchorIndex {
  readonly #destinations = new Map<string, Set<string>>();
  readonly #samples = new Map<string, string[]>();
  readonly #targets = new Map<CompactPage, TargetTokens>();
  constructor(edges: LinkEdges) {
    for (let edge = 0; edge < edges.size; edge += 1)
      for (const { text } of edges.anchors(edge)) {
        const urls = this.#destinations.get(text) ?? new Set<string>();
        urls.add(edges.targetUrl(edge));
        this.#destinations.set(text, urls);
      }
  }
  destinationCount(text: string) {
    return this.#destinations.get(text)?.size ?? 0;
  }
  destinationSample(text: string) {
    const known = this.#samples.get(text);
    if (known) return known;
    const sample = [...(this.#destinations.get(text) ?? [])]
      .sort(compareText)
      .slice(0, p.diagnostic_destination_limit);
    this.#samples.set(text, sample);
    return sample;
  }
  targetTokens(page: CompactPage) {
    const known = this.#targets.get(page);
    if (known) return known;
    const read = { title: tokens(page.title), h1: tokens(page.h1) };
    this.#targets.set(page, read);
    return read;
  }
}
function diagnoses(text: string, target: TargetTokens | undefined, destinationCount: number) {
  const rows: { kind: string; title: number | null; h1: number | null }[] = [];
  if (p.generic_texts.includes(text) || /^(?:https?:\/\/|www\.)/u.test(text))
    rows.push({ kind: 'generic', title: null, h1: null });
  if (destinationCount >= p.repeated_destination_min)
    rows.push({ kind: 'repeated_destination', title: null, h1: null });
  if (!target) return rows;
  const terms = tokens(text);
  const title = coverage(terms, target.title);
  const h1 = coverage(terms, target.h1);
  if (
    title !== null &&
    h1 !== null &&
    title <= p.low_alignment_coverage_max &&
    h1 <= p.low_alignment_coverage_max
  )
    rows.push({
      kind: 'low_lexical_alignment',
      title: Number(title.toFixed(6)),
      h1: Number(h1.toFixed(6)),
    });
  return rows;
}
type Diagnosis = ReturnType<typeof diagnoses>[number];
function group(
  grouped: Map<string, Diagnostic>,
  spec: Diagnosis,
  text: string,
  targetUrl: string,
  region: string,
  index: AnchorIndex,
) {
  const alignment = spec.kind === 'low_lexical_alignment';
  const key = JSON.stringify([spec.kind, text, alignment ? targetUrl : '']);
  const row = grouped.get(key) ?? {
    kind: spec.kind,
    anchor_text: text,
    occurrences: 0,
    destination_count: alignment ? 1 : index.destinationCount(text),
    destinations: alignment ? [targetUrl] : index.destinationSample(text),
    regions: new Set<string>(),
    title_coverage: spec.title,
    h1_coverage: spec.h1,
  };
  row.occurrences += 1;
  row.regions.add(region);
  grouped.set(key, row);
}
export function anchorDiagnostics(
  outs: number[],
  { edges, pages }: { edges: LinkEdges; pages: CompactPage[] },
  index: AnchorIndex,
) {
  const grouped = new Map<string, Diagnostic>();
  for (const edge of outs) {
    const target = edges.target(edge) >= 0 ? pages[edges.target(edge)] : undefined;
    const terms = target && index.targetTokens(target);
    for (const { text, region } of edges.anchors(edge)) {
      for (const spec of diagnoses(text, terms, index.destinationCount(text)))
        group(grouped, spec, text, edges.targetUrl(edge), region, index);
    }
  }
  return [...grouped]
    .sort(([a], [b]) => compareText(a, b))
    .map(([, row]) => ({ ...row, regions: [...row.regions].sort(compareText) }));
}
type AnchorDiagnostic = ReturnType<typeof anchorDiagnostics>[number];

export function keptDiagnostics(rows: AnchorDiagnostic[], budget: SharedBudget) {
  const allowed = Math.min(budget.allowance(), p.diagnostic_page_bytes);
  const kept = new Set<AnchorDiagnostic>();
  let bytes = 0;
  for (const row of rows.toSorted((a, b) => b.occurrences - a.occurrences)) {
    const size = Buffer.byteLength(JSON.stringify(row));
    if (kept.size >= p.diagnostic_page_rows) break;
    if (bytes + size > allowed) continue;
    bytes += size;
    kept.add(row);
  }
  budget.spend(bytes);
  if (kept.size === rows.length) return { rows, counts: null };
  const counts: Record<string, number> = {};
  for (const { kind } of rows) counts[kind] = (counts[kind] ?? 0) + 1;
  return { rows: rows.filter((row) => kept.has(row)), counts };
}
