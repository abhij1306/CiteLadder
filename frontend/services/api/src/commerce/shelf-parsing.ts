import { z } from 'zod';
import { auditPolicy } from '../audits/config.ts';
import { canonicalPage } from '../page-identity.ts';
import { AMOUNT_CHARACTERS, localizedPrice } from './projection-facts.ts';
import { onlyOf } from '../lists.ts';
import { domainMatches } from '../analysis/domains.ts';
import { stripTrailing } from '../text-order.ts';
import { failureFacts, getLogger } from '../logging.ts';
import { fitsIndexKey } from '../db/index-key.ts';
import { sourcePatterns } from '../config/source-patterns.ts';
import { policy } from '../config.ts';

export const shelfPolicy = auditPolicy.commerce_shelf;
export const boundedText = (text: string, limit: number) => [...text].slice(0, limit).join('');
type RecommendationSpan = {
  text: string;
  rank: number | null;
  orderObservable: boolean;
  listed: boolean;
};
function listItem(line: string): RecommendationSpan | null {
  const [, rank, ordered] = /^(\d{1,2})[.)]\s+(\S.*)$/u.exec(line) ?? [];
  if (ordered !== undefined)
    return { text: ordered.trim(), rank: Number(rank), orderObservable: true, listed: true };
  const [, bullet] = /^[-*•]\s+(\S.*)$/u.exec(line) ?? [];
  return bullet === undefined
    ? null
    : { text: bullet.trim(), rank: null, orderObservable: false, listed: true };
}
function recommendationSpans(answer: string): RecommendationSpan[] {
  const spans: RecommendationSpan[] = [];
  let open = false;
  let gap = false;
  for (const line of answer.split(/\r\n|[\n\r\v\f\u0085\u2028\u2029]/u)) {
    const cleaned = line.trim();
    if (!cleaned) {
      gap = true;
      continue;
    }
    const item = listItem(cleaned);
    const continues: boolean = open && !(gap && cleaned === line.trimEnd());
    gap = false;
    const last = spans.at(-1);
    if (item) spans.push(item);
    else if (last && continues) last.text += ` ${cleaned}`;
    open = item !== null || continues;
  }
  if (spans.length) return spans.slice(0, shelfPolicy.span_limit);
  const prose = answer
    .trim()
    .split(/(?<=[.!?])\s+|;/u)
    .map((text) => text.trim())
    .filter(Boolean);
  return (prose.length ? prose : ['']).slice(0, shelfPolicy.span_limit).map((text) => ({
    text: boundedText(text.trim(), shelfPolicy.span_chars),
    rank: null,
    orderObservable: false,
    listed: false,
  }));
}

export const productSchema = z.object({
  id: z.uuid(),
  canonical_url: z.string(),
  name: z.string(),
  brand: z.string(),
  gtin: z.string().nullish(),
  sku: z.string().nullish(),
  mpn: z.string().nullish(),
  page_urls: z.array(z.string()).default([]),
  attributes: z.record(z.string(), z.unknown()).default({}),
});
export const competitorSchema = z.object({
  id: z.uuid(),
  canonical_url: z.string(),
  product_name: z.string(),
  brand_name: z.string(),
});
export const frozenTargetSchema = z.object({
  kind: z.enum(['product', 'category']),
  id: z.uuid(),
  products: z.array(z.unknown()).transform((items) =>
    items.flatMap((item) => {
      const parsed = productSchema.safeParse(item);
      return parsed.success ? [parsed.data] : [];
    }),
  ),
  approved_competitors: z.array(z.unknown()).transform((items) =>
    items.flatMap((item) => {
      const parsed = competitorSchema.safeParse(item);
      return parsed.success ? [parsed.data] : [];
    }),
  ),
});
export type FrozenShelfTarget = z.output<typeof frozenTargetSchema>;
export type ShelfCatalog = Pick<FrozenShelfTarget, 'products' | 'approved_competitors'>;
export type FrozenProduct = FrozenShelfTarget['products'][number];
export type ShelfMatch =
  | {
      product: FrozenProduct;
      competitor: null;
      confidence: number;
      twins: readonly FrozenProduct[];
    }
  | { product: null; competitor: FrozenShelfTarget['approved_competitors'][number]; confidence: 1 }
  | { product: null; competitor: null; confidence: 0 };
export const NO_MATCH: ShelfMatch = { product: null, competitor: null, confidence: 0 };

export function matchPageUrl(url: string, target: ShelfCatalog): ShelfMatch {
  const page = canonicalPage(url);
  if (!page) return NO_MATCH;
  const product = target.products.find((row) =>
    [row.canonical_url, ...row.page_urls].some((url) => canonicalPage(url) === page),
  );
  if (product) return { product, competitor: null, confidence: 1, twins: [] };
  const competitor = target.approved_competitors.find(
    (row) => canonicalPage(row.canonical_url) === page,
  );
  return competitor ? { product: null, competitor, confidence: 1 } : NO_MATCH;
}

const resolvedRecommendationSchema = z.object({
  span: z.number().int().nonnegative(),
  kind: z.enum(['product', 'brand']).default('product'),
  title: z.string().min(1).max(512),
  brand: z.string().max(255).default(''),
  product_url: z.string().max(2048).default(''),
  merchant_url: z.string().max(2048).default(''),
});
export const resolvedBatchSchema = z.object({
  recommendations: z.array(resolvedRecommendationSchema),
});
type ResolvedRecommendation = z.output<typeof resolvedRecommendationSchema>;
export type ShelfResolver = { model: string; resolve(spans: string[]): Promise<unknown> };
type ResolverOutcome = 'resolved' | 'omitted' | 'not_needed' | 'failed' | 'unavailable';
export type PreparedRecommendation = {
  span: RecommendationSpan;
  resolved: ResolvedRecommendation | null;
  model: string;
  outcome: ResolverOutcome;
  shared: boolean;
};
type AnswerExtraction = { model: string; spans: string[]; items: ResolvedRecommendation[] };
export type PreparedAnswer = {
  recommendations: PreparedRecommendation[];
  extraction: AnswerExtraction | null;
};
type ExtractionSource = { resolver?: ShelfResolver };

const hasProductSignal = (span: RecommendationSpan) =>
  span.listed ||
  /https?:\/\/|[$£€₹]\s*\d|\b(?:AUD|USD|CAD|NZD|GBP|EUR|INR)\s*\d/iu.test(span.text) ||
  /\s\p{Lu}\p{L}/u.test(span.text);

async function extract(
  texts: string[],
  { resolver }: ExtractionSource,
): Promise<{ extraction: AnswerExtraction | null; failed: boolean; shared: Set<number> }> {
  if (!resolver || !texts.length) return { extraction: null, failed: false, shared: new Set() };
  const startedAt = performance.now();
  try {
    const batch = resolvedBatchSchema.parse(await resolver.resolve(texts));
    const valid = batch.recommendations.filter((item) => item.span < texts.length);
    const spanOf = valid.map((item) => item.span);
    const shared = new Set(spanOf.filter((span, index) => spanOf.indexOf(span) !== index));
    return {
      extraction: {
        model: resolver.model,
        spans: texts,
        items: valid.slice(0, shelfPolicy.result_limit),
      },
      failed: false,
      shared,
    };
  } catch (error) {
    getLogger('commerce.shelf').warning('commerce_shelf_resolution_failed', {
      model: resolver.model,
      spans: texts.length,
      ...failureFacts(error),
      elapsed_ms: Math.round(performance.now() - startedAt),
    });
    return { extraction: null, failed: true, shared: new Set() };
  }
}

export async function prepareRecommendations(
  answer: string,
  source: ExtractionSource = {},
): Promise<PreparedAnswer> {
  const spans = recommendationSpans(answer);
  const signalled = spans.filter(hasProductSignal);
  const texts = signalled.map((span) => boundedText(span.text, shelfPolicy.span_chars));
  const { extraction, failed, shared } = await extract(texts, source);
  const model = extraction?.model ?? source.resolver?.model ?? '';
  const unresolved = (span: RecommendationSpan): PreparedRecommendation => {
    if (!signalled.includes(span))
      return { span, resolved: null, model: '', outcome: 'not_needed', shared: false };
    if (extraction) return { span, resolved: null, model, outcome: 'omitted', shared: false };
    const outcome = failed ? 'failed' : 'unavailable';
    return { span, resolved: null, model, outcome, shared: false };
  };
  const recommendations = spans.flatMap((span): PreparedRecommendation[] => {
    const index = signalled.indexOf(span);
    const items = extraction?.items.filter((item) => index >= 0 && item.span === index) ?? [];
    if (!items.length) return [unresolved(span)];
    const shown = items.length > 1 ? { ...span, rank: null, orderObservable: false } : span;
    return items.map((item): PreparedRecommendation => ({
      span: shown,
      resolved: item,
      model,
      outcome: 'resolved',
      shared: shared.has(index),
    }));
  });
  return { recommendations, extraction };
}

export const NO_PRICE = { price: null, currency: '' };
const OBSERVED_PRICE = new RegExp(
  String.raw`([$£€₹]|AUD|USD|CAD|NZD|GBP|EUR|INR)\s*(\d[${AMOUNT_CHARACTERS}]*)`,
  'giu',
);
const LINKED_TEXT = /\[([^\]]{0,512})\]\([^)]{0,2048}\)|\[([^\]]{0,512})$|https?:\/\/\S+/giu;
const QUOTED_TEXT = /["“][^"”\n]{0,512}(?:["”]|$)/gu;
const nameQualifiers = new Set<string>(shelfPolicy.name_qualifiers);
function nameAt(lower: string, name: string) {
  const words = name
    .toLowerCase()
    .split(/\s+/u)
    .filter((word) => word && !nameQualifiers.has(word.replaceAll(/['’]/gu, '')));
  for (let end = words.length; end > 0; end--) {
    const lead = words.slice(0, end).join(' ');
    if (lead.length < shelfPolicy.match_min_chars) break;
    const at = lower.indexOf(lead);
    if (at >= 0) return at;
  }
  return -1;
}
const blank = (text: string) => ' '.repeat(text.length);
function priceClause(span: string, name: string) {
  const labelled = span.replace(LINKED_TEXT, (link, label?: string, open?: string) =>
    ` ${label ?? open ?? ''}`.padEnd(link.length),
  );
  const text = span.replace(LINKED_TEXT, blank).replace(QUOTED_TEXT, blank);
  const lower = text.toLowerCase();
  const from = name.trim() ? nameAt(labelled.toLowerCase(), name) : 0;
  if (from < 0) return '';
  const ends = shelfPolicy.price_clause_breaks
    .map((token) => lower.indexOf(token, from))
    .filter((end) => end >= 0);
  return text.slice(from, Math.min(text.length, ...ends));
}
const RANGE_END = /^\s*(?:[-–—]|to\s)\s*(?:[$£€₹]\s*)?\d/iu;
const QUALIFIER_WINDOW = 12;
const qualifiedAmount = (text: string, match: RegExpExecArray) => {
  const end = match.index + match[0].length;
  const around =
    ` ${text.slice(Math.max(0, match.index - QUALIFIER_WINDOW), match.index)} | ${text.slice(end, end + QUALIFIER_WINDOW)} `.toLowerCase();
  return (
    RANGE_END.test(text.slice(end)) ||
    policy.commerce.ambiguous_price_tokens.some((token) => around.includes(token))
  );
};
export function observedPrice(
  span: string,
  locale: string,
  name = '',
): { price: number | null; currency: string } {
  const text = priceClause(span, name);
  const [only, ...more] = text.matchAll(OBSERVED_PRICE);
  const [, symbol, amount] = only ?? [];
  if (!only || symbol === undefined || amount === undefined) return NO_PRICE;
  if (more.length || qualifiedAmount(text, only)) return NO_PRICE;
  const marker = symbol.toUpperCase();
  const currencies = new Set(
    locale
      .toUpperCase()
      .split(/[-_]/u)
      .flatMap((part) => {
        const value =
          shelfPolicy.dollar_currencies[part as keyof typeof shelfPolicy.dollar_currencies];
        return value ? [value] : [];
      }),
  );
  const currency =
    marker === '$'
      ? (onlyOf(currencies) ?? '')
      : ({ '£': 'GBP', '€': 'EUR', '₹': 'INR' }[marker] ?? marker);
  return { price: localizedPrice(amount), currency };
}
const answerCarries = (answer: string, canonical: string) =>
  (answer.match(/https?:\/\/[^\s)\]}>,"']+/giu) ?? []).some(
    (value) => canonicalPage(stripTrailing(value, '.;:!?')) === canonical,
  );
const NO_MERCHANT = { url: '', domain: '' };
const nonSellerHosts = [
  ...shelfPolicy.non_pdp_hosts,
  ...sourcePatterns.SOURCE_CLASS_DOMAIN_TABLES.flatMap(([, domains]) => domains),
];
export const nonSellerHost = (hostname: string) =>
  nonSellerHosts.some((domain) => domainMatches(hostname, domain));
const retailerHost = (hostname: string) =>
  policy.commerce.marketplaces.retailer_domains.some((domain) => domainMatches(hostname, domain));
const sellerPath = (pathname: string) =>
  shelfPolicy.seller_paths.some((token) => pathname.toLowerCase().includes(token));
export function sellerMerchant(
  url: string,
  evidence: { answer: string; citations: string[]; sellerHosts: string[] },
): { url: string; domain: string } {
  const trimmed = url.trim();
  const canonical = canonicalPage(trimmed);
  if (!canonical || !answerCarries(evidence.answer, canonical)) return NO_MERCHANT;
  if (evidence.citations.some((value) => canonicalPage(value) === canonical)) return NO_MERCHANT;
  const parsed = new URL(canonical);
  if (nonSellerHost(parsed.hostname)) return NO_MERCHANT;
  if (shelfPolicy.excluded_paths.some((token) => parsed.pathname.toLowerCase().includes(token)))
    return NO_MERCHANT;
  const seller =
    retailerHost(parsed.hostname) ||
    sellerPath(parsed.pathname) ||
    evidence.sellerHosts.some((domain) => domainMatches(parsed.hostname, domain));
  return seller ? { url: trimmed, domain: parsed.hostname.toLowerCase() } : NO_MERCHANT;
}
export function resolvedCompetitorUrl(
  url: string,
  evidence: { answer: string; citations: string[]; ownedHosts: string[] },
): string | null {
  const canonical = canonicalPage(url);
  if (!canonical || evidence.citations.some((value) => canonicalPage(value) === canonical))
    return null;
  return answerCarries(evidence.answer, canonical)
    ? competitorPageUrl(canonical, evidence.ownedHosts)
    : null;
}
export function competitorPageUrl(url: string, ownedHosts: string[]): string | null {
  const canonical = canonicalPage(url);
  if (!canonical || !fitsIndexKey(canonical)) return null;
  const parsed = new URL(canonical);
  const within = (domains: readonly string[]) =>
    domains.some((domain) => domainMatches(parsed.hostname, domain));
  if (within(shelfPolicy.non_pdp_hosts) || within(ownedHosts)) return null;
  if (shelfPolicy.excluded_paths.some((token) => parsed.pathname.toLowerCase().includes(token)))
    return null;
  return canonical;
}
