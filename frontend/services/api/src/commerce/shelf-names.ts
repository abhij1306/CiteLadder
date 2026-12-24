import { countedMatches, normalizeText, type EntityPolicy } from '../analysis/aliases.ts';
import { entityKey } from '../analysis/entity-matching.ts';
import { canonicalPage } from '../page-identity.ts';
import {
  identifiers,
  longEnough,
  POSSESSIVE,
  productForms,
  qualifiers,
  shelfIndex,
  startsWith,
  wordsOf,
  type Words,
} from './shelf-index.ts';
import {
  NO_MATCH,
  shelfPolicy,
  type FrozenProduct,
  type ShelfCatalog,
  type ShelfMatch,
} from './shelf-parsing.ts';

export type BrandRules = Readonly<Record<string, EntityPolicy>>;
type Lead = { start: number; length: number; confidence: number };
type Found = {
  start: number;
  length: number;
  match: ShelfMatch;
  product: FrozenProduct | null;
  linked: boolean;
};
const owned = (
  product: FrozenProduct,
  at: Pick<Found, 'start' | 'length' | 'linked'> & { confidence: number },
): Found => ({
  start: at.start,
  length: at.length,
  linked: at.linked,
  product,
  match: { product, competitor: null, confidence: at.confidence, twins: [] },
});
function occurrences(words: Words, form: Words): number[] {
  if (!form.length) return [];
  return words.flatMap((_, at) => (startsWith(words, at, form) ? [at] : []));
}

type BrandMention = { at: number; length: number };
type Haystack = {
  text: string;
  counted: boolean;
  words: Words;
  sentenceStarts: ReadonlySet<number>;
  brandAt(brand: string): BrandMention[];
};

const SENTENCE_END = /(?<=[.!?])\s+/u;
function sentenceStarts(text: string) {
  const starts = new Set<number>();
  let count = 0;
  for (const sentence of text.split(SENTENCE_END)) {
    if (count) starts.add(count);
    count += wordsOf(sentence).length;
  }
  return starts;
}

function haystack(text: string, rules: BrandRules | null): Haystack {
  const tokens = normalizeText(text).split(' ').filter(Boolean);
  const index = new Map<number, number>();
  const words: string[] = [];
  let offset = 0;
  for (const token of tokens) {
    index.set(offset, words.length);
    if (token !== POSSESSIVE) words.push(token);
    offset += Array.from(token).length + 1;
  }
  const mentions = (brand: string): BrandMention[] => {
    if (!rules) {
      const own = wordsOf(brand);
      return occurrences(words, own).map((at) => ({ at, length: own.length }));
    }
    return countedMatches([brand], text, rules[entityKey(brand)]).flatMap((mention) => {
      const at = index.get(mention.offset);
      return at === undefined ? [] : [{ at, length: wordsOf(mention.text).length }];
    });
  };
  const known = new Map<string, BrandMention[]>();
  const brandAt = (brand: string) => {
    const found = known.get(brand) ?? mentions(brand);
    known.set(brand, found);
    return found;
  };
  return { text, counted: rules !== null, words, sentenceStarts: sentenceStarts(text), brandAt };
}

function leadsOf(text: Haystack, product: FrozenProduct): Lead[] {
  const { own, forms } = productForms(product);
  const { words, sentenceStarts: starts } = text;
  const oneSentence = (from: number, to: number) => {
    for (let at = from + 1; at < to; at++) if (starts.has(at)) return false;
    return true;
  };
  const foreign = (word: string | undefined) =>
    word !== undefined && qualifiers.has(word) && !own.has(word);
  if (!wordsOf(product.brand).length)
    return forms.flatMap((form) =>
      occurrences(words, form.words).map((start) => ({
        start,
        length: form.words.length,
        confidence: form.confidence,
      })),
    );
  return text.brandAt(product.brand).flatMap(({ at, length }) => {
    if (foreign(words[at - 1])) return [];
    let after = at + length;
    const found: Lead[] = [];
    for (;;) {
      for (const form of forms)
        if (startsWith(words, after, form.words) && oneSentence(at, after + form.words.length))
          found.push({ start: at, length: form.words.length, confidence: form.confidence });
      const word = words[after];
      if (word === undefined || !qualifiers.has(word) || foreign(word)) return found;
      after++;
    }
  });
}

function brandLed(text: Haystack) {
  const known = new Map<string, Lead[]>();
  return (product: FrozenProduct): Found[] => {
    const key = JSON.stringify([product.brand, product.name]);
    const leads = known.get(key) ?? leadsOf(text, product);
    known.set(key, leads);
    return leads.map((lead) => owned(product, { ...lead, linked: false }));
  };
}

const beyondBrand = (name: string, brand: string) => {
  const own = new Set(wordsOf(brand));
  return wordsOf(name).some((word) => !own.has(word));
};

function linked(words: Words, values: Array<string | null | undefined>) {
  return values.flatMap((value) => {
    const form = wordsOf(value ?? '');
    return longEnough(form) ? occurrences(words, form) : [];
  });
}
const bySpecificity = (a: Found, b: Found) => {
  if (a.start !== b.start) return a.start - b.start;
  if (a.length === b.length) return 0;
  return b.length > a.length ? 1 : -1;
};

export function matchRecommendation(
  text: string,
  target: ShelfCatalog,
  rules: BrandRules | null = null,
): ShelfMatch {
  const hay = haystack(text, rules);
  const found: Found[] = [];
  const led = brandLed(hay);
  for (const product of shelfIndex(target.products).productsIn(hay)) {
    for (const start of linked(hay.words, identifiers(product)))
      found.push(owned(product, { start, length: Infinity, confidence: 1, linked: true }));
    found.push(...led(product));
  }
  for (const competitor of target.approved_competitors) {
    const match: ShelfMatch = { product: null, competitor, confidence: 1 };
    const name = beyondBrand(competitor.product_name, competitor.brand_name)
      ? competitor.product_name
      : '';
    for (const start of linked(hay.words, [competitor.canonical_url]))
      found.push({ start, length: Infinity, match, product: null, linked: true });
    for (const start of linked(hay.words, [name]))
      found.push({ start, length: wordsOf(name).length, match, product: null, linked: false });
  }
  found.sort(bySpecificity);
  const [best] = found;
  if (!best?.match.product) return best?.match ?? NO_MATCH;
  const tied = found.flatMap((row) =>
    row.product && row.start === best.start && row.length === best.length ? [row.product] : [],
  );
  const products = [...new Map(tied.map((product) => [product.id, product])).values()];
  const tiedIds = new Set(products.map((product) => product.id));
  const link = found.find((row) => row.linked && row.product && tiedIds.has(row.product.id));
  if (link) return link.match;
  const [first, ...twins] = products;
  return first
    ? { product: first, competitor: null, confidence: best.match.confidence, twins }
    : best.match;
}

export function creditedHolders(matched: ShelfMatch): ShelfMatch[] {
  if (!matched.product) return [matched];
  const twins = matched.twins.slice(0, shelfPolicy.credited_products_max - 1);
  return [matched, ...twins.map((product) => ({ ...matched, product, twins: [] }))];
}

export const spokenWords = (text: string): Words => haystack(text, null).words;

export function namedBrand(text: string, target: ShelfCatalog, rules: BrandRules | null = null) {
  const hay = haystack(text, rules);
  let best = { at: Infinity, brand: '' };
  for (const brand of [
    ...shelfIndex(target.products).brandsIn(hay),
    ...target.approved_competitors.map((row) => row.brand_name),
  ]) {
    if (normalizeText(brand).length < shelfPolicy.match_min_chars) continue;
    const at = Math.min(...hay.brandAt(brand).map((mention) => mention.at));
    if (at < best.at) best = { at, brand: brand.trim() };
  }
  return best.brand;
}

export function ownProduct(
  observed: { title: string; brand: string },
  own: { brands: readonly string[]; catalog: ShelfCatalog },
) {
  const brands = new Set(own.brands.map((brand) => wordsOf(brand).join(' ')).filter(Boolean));
  const brand = wordsOf(observed.brand).join(' ');
  if (brand) return brands.has(brand);
  let title = wordsOf(observed.title);
  while (title[0] !== undefined && shelfPolicy.leading_articles.includes(title[0]))
    title = title.slice(1);
  if (!title.length) return false;
  if (brands.has(title.join(' '))) return true;
  return shelfIndex(own.catalog.products)
    .linesFrom(title)
    .some((line) => startsWith(line, 0, title) && title.length <= line.length);
}

export function matchPageUrl(url: string, target: ShelfCatalog): ShelfMatch {
  const page = canonicalPage(url);
  if (!page) return NO_MATCH;
  const product = shelfIndex(target.products).onPage(page);
  if (product) return { product, competitor: null, confidence: 1, twins: [] };
  const competitor = target.approved_competitors.find(
    (row) => canonicalPage(row.canonical_url) === page,
  );
  return competitor ? { product: null, competitor, confidence: 1 } : NO_MATCH;
}
