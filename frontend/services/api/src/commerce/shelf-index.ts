import { setImmediate as nextTurn } from 'node:timers/promises';

import { NameFinder, normalizeText } from '../analysis/aliases.ts';
import { canonicalPage } from '../page-identity.ts';
import { shelfPolicy, type FrozenProduct } from './shelf-parsing.ts';

export type Words = readonly string[];

export const qualifiers = new Set<string>(shelfPolicy.name_qualifiers);
const generic = new Set<string>(shelfPolicy.generic_name_words);

export const POSSESSIVE = 's';
export const wordsOf = (value: string) =>
  normalizeText(value.replaceAll(/['’]s\b/giu, ''))
    .split(' ')
    .filter((word) => word && word !== POSSESSIVE);

export function startsWith(words: Words, at: number, form: Words) {
  return form.every((word, offset) => {
    const token = words[at + offset];
    const last = offset === form.length - 1 && form.length >= 2;
    return token === word || (last && token === `${word}s`);
  });
}

export const longEnough = (form: Words) => form.join(' ').length >= shelfPolicy.match_min_chars;

export function productForms(product: FrozenProduct) {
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

export const identifiers = (product: FrozenProduct) => [
  product.canonical_url,
  ...product.page_urls,
  ...[product.gtin, product.sku, product.mpn].filter((code) => code && /\d/u.test(code)),
];

const grouped = <K, V>(groups: Map<K, Set<V>>, key: K, value: V) => {
  const group = groups.get(key);
  if (group) group.add(value);
  else groups.set(key, new Set([value]));
};

export class FormIndex<T> {
  private readonly holders = new Map<string, Set<T>>();
  private readonly lengths = new Map<string, Set<number>>();

  add(form: Words, holder: T): void {
    const [first] = form;
    if (first === undefined) return;
    grouped(this.holders, form.join(' '), holder);
    grouped(this.lengths, first, form.length);
  }

  within(words: Words): Set<T> {
    const keys = new Set<string>();
    for (const [at, word] of words.entries())
      for (const length of this.lengths.get(word) ?? []) {
        if (at + length > words.length) continue;
        const key = words.slice(at, at + length).join(' ');
        keys.add(key);
        if (length >= 2 && key.endsWith('s')) keys.add(key.slice(0, -1));
      }
    return new Set([...keys].flatMap((key) => [...(this.holders.get(key) ?? [])]));
  }
}

export class ShelfIndex {
  private readonly products: readonly FrozenProduct[];
  private indexed = 0;
  private readonly pages = new Map<string, number>();
  private readonly linked = new FormIndex<number>();
  private readonly named = new FormIndex<number>();
  private readonly brands = new Set<string>();
  private readonly spelledBrands = new FormIndex<string>();
  private readonly countedBrands = new NameFinder();
  private readonly lines = new Map<string, Map<string, Words>>();

  constructor(products: readonly FrozenProduct[]) {
    this.products = products;
  }

  addNext(): boolean {
    const at = this.indexed;
    const product = this.products[at];
    if (!product) return false;
    this.indexed++;
    this.addPages(product, at);
    this.addNames(product, at);
    this.addBrand(product.brand);
    return true;
  }

  private addPages(product: FrozenProduct, at: number) {
    for (const url of [product.canonical_url, ...product.page_urls]) {
      const page = canonicalPage(url);
      if (page && !this.pages.has(page)) this.pages.set(page, at);
    }
    for (const value of identifiers(product)) {
      const form = wordsOf(value ?? '');
      if (longEnough(form)) this.linked.add(form, at);
    }
  }

  private addNames(product: FrozenProduct, at: number) {
    const { forms } = productForms(product);
    for (const form of forms) this.named.add(form.words, at);
    const line = forms.at(-1)?.words;
    const [first] = line ?? [];
    if (!line || first === undefined) return;
    const lines = this.lines.get(first) ?? new Map<string, Words>();
    lines.set(line.join(' '), line);
    this.lines.set(first, lines);
  }

  private addBrand(brand: string) {
    if (this.brands.has(brand)) return;
    this.brands.add(brand);
    this.spelledBrands.add(wordsOf(brand), brand);
    this.countedBrands.add(brand);
  }

  onPage(page: string): FrozenProduct | undefined {
    const at = this.pages.get(page);
    return at === undefined ? undefined : this.products[at];
  }

  brandsIn({ text, words, counted }: { text: string; words: Words; counted: boolean }): string[] {
    const possible = counted
      ? this.countedBrands.possiblyIn(text)
      : this.spelledBrands.within(words);
    return possible.size ? [...this.brands].filter((brand) => possible.has(brand)) : [];
  }

  productsIn(text: { text: string; words: Words; counted: boolean }): FrozenProduct[] {
    const linked = this.linked.within(text.words);
    const named = this.named.within(text.words);
    if (!linked.size && !named.size) return [];
    const brands = new Set(this.brandsIn(text));
    const found = new Set(linked);
    for (const at of named) {
      const brand = this.products[at]?.brand ?? '';
      if (brands.has(brand) || !wordsOf(brand).length) found.add(at);
    }
    return [...found].sort((a, b) => a - b).flatMap((at) => this.products[at] ?? []);
  }

  linesFrom(title: Words): Words[] {
    return [...(this.lines.get(title[0] ?? '')?.values() ?? [])];
  }
}

const indexes = new WeakMap<readonly FrozenProduct[], ShelfIndex>();

function indexOf(products: readonly FrozenProduct[]): ShelfIndex {
  const known = indexes.get(products);
  if (known) return known;
  const index = new ShelfIndex(products);
  indexes.set(products, index);
  return index;
}

export function shelfIndex(products: readonly FrozenProduct[]): ShelfIndex {
  const index = indexOf(products);
  while (index.addNext());
  return index;
}

export async function indexShelf(products: readonly FrozenProduct[]): Promise<void> {
  const index = indexOf(products);
  await inTurns(() => index.addNext());
}

export async function inTurns(next: () => boolean): Promise<void> {
  let turnEnds = performance.now() + shelfPolicy.index_turn_ms;
  while (next()) {
    if (performance.now() < turnEnds) continue;
    await nextTurn(); // NOSONAR
    turnEnds = performance.now() + shelfPolicy.index_turn_ms;
  }
}
