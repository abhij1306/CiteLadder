import { countedMatches, normalizeText, type EntityPolicy } from '../analysis/aliases.ts';
import { entityKey } from '../analysis/entity-matching.ts';
import {
  NO_MATCH,
  shelfPolicy,
  type FrozenProduct,
  type ShelfCatalog,
  type ShelfMatch,
} from './shelf-parsing.ts';

export type BrandRules = Readonly<Record<string, EntityPolicy>>;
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
type Words = readonly string[];

const qualifiers = new Set<string>(shelfPolicy.name_qualifiers);
const generic = new Set<string>(shelfPolicy.generic_name_words);

const POSSESSIVE = 's';
const wordsOf = (value: string) =>
  normalizeText(value.replaceAll(/['’]s\b/giu, ''))
    .split(' ')
    .filter((word) => word && word !== POSSESSIVE);

function startsWith(words: Words, at: number, form: Words) {
  return form.every((word, offset) => {
    const token = words[at + offset];
    const last = offset === form.length - 1 && form.length >= 2;
    return token === word || (last && token === `${word}s`);
  });
}

const longEnough = (form: Words) => form.join(' ').length >= shelfPolicy.match_min_chars;
function occurrences(words: Words, form: Words): number[] {
  if (!form.length) return [];
  return words.flatMap((_, at) => (startsWith(words, at, form) ? [at] : []));
}

type Haystack = {
  words: Words;
  sentenceStarts: ReadonlySet<number>;
  brandAt(brand: string): { at: number; length: number }[];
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
  const brandAt = (brand: string) => {
    if (!rules) {
      const own = wordsOf(brand);
      return occurrences(words, own).map((at) => ({ at, length: own.length }));
    }
    return countedMatches([brand], text, rules[entityKey(brand)]).flatMap((mention) => {
      const at = index.get(mention.offset);
      return at === undefined ? [] : [{ at, length: wordsOf(mention.text).length }];
    });
  };
  return { words, sentenceStarts: sentenceStarts(text), brandAt };
}

function productForms(product: FrozenProduct) {
  const name = wordsOf(product.name);
  const brand = wordsOf(product.brand);
  const branded = brand.length > 0 && brand.every((word, at) => name[at] === word);
  const rest = branded ? name.slice(brand.length) : name;
  const model = rest.filter((word) => !qualifiers.has(word));
  let end = model.length;
  for (let last = model.at(-1); last !== undefined && generic.has(last); last = model[end - 1])
    end--;
  const short = model.slice(0, end);
  const forms = [
    ...(rest.length ? [{ words: rest, confidence: 1 }] : []),
    ...[model, short]
      .filter((form) => form.length >= 2)
      .map((form) => ({ words: form, confidence: shelfPolicy.model_name_match_confidence })),
  ];
  return { own: new Set(name), forms: forms.filter((form) => longEnough(form.words)) };
}

function brandLed(text: Haystack, product: FrozenProduct): Found[] {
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
      occurrences(words, form.words).map((start) =>
        owned(product, {
          start,
          length: form.words.length,
          confidence: form.confidence,
          linked: false,
        }),
      ),
    );
  return text.brandAt(product.brand).flatMap(({ at, length }) => {
    if (foreign(words[at - 1])) return [];
    let after = at + length;
    const found: Found[] = [];
    for (;;) {
      for (const form of forms)
        if (startsWith(words, after, form.words) && oneSentence(at, after + form.words.length))
          found.push(
            owned(product, {
              start: at,
              length: form.words.length,
              confidence: form.confidence,
              linked: false,
            }),
          );
      const word = words[after];
      if (word === undefined || !qualifiers.has(word) || foreign(word)) return found;
      after++;
    }
  });
}

const identifiers = (product: FrozenProduct) => [
  product.canonical_url,
  ...product.page_urls,
  ...[product.gtin, product.sku, product.mpn].filter((code) => code && /\d/u.test(code)),
];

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
  for (const product of target.products) {
    for (const start of linked(hay.words, identifiers(product)))
      found.push(owned(product, { start, length: Infinity, confidence: 1, linked: true }));
    found.push(...brandLed(hay, product));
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
  const link = found.find(
    (row) => row.linked && products.some((product) => product.id === row.product?.id),
  );
  if (link) return link.match;
  const [first, ...twins] = products;
  return first
    ? { product: first, competitor: null, confidence: best.match.confidence, twins }
    : best.match;
}

export const creditedHolders = (matched: ShelfMatch): ShelfMatch[] =>
  matched.product
    ? [matched, ...matched.twins.map((product) => ({ ...matched, product, twins: [] }))]
    : [matched];

export function namedBrand(text: string, target: ShelfCatalog, rules: BrandRules | null = null) {
  const hay = haystack(text, rules);
  let best = { at: Infinity, brand: '' };
  for (const brand of [
    ...target.products.map((row) => row.brand),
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
  const brands = own.brands.map((brand) => wordsOf(brand).join(' ')).filter(Boolean);
  const brand = wordsOf(observed.brand).join(' ');
  if (brand) return brands.includes(brand);
  let title = wordsOf(observed.title);
  while (title[0] !== undefined && shelfPolicy.leading_articles.includes(title[0]))
    title = title.slice(1);
  if (!title.length) return false;
  if (brands.includes(title.join(' '))) return true;
  return own.catalog.products.some((product) => {
    const line = productForms(product).forms.at(-1)?.words ?? [];
    return startsWith(line, 0, title) && title.length <= line.length;
  });
}
