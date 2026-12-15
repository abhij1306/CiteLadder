import { policy } from '../config.ts';
import { onlyOf } from '../lists.ts';
import type { CatalogFacts } from '../site-health/analysis/catalog-facts.ts';
import { pathLocale } from '../site-health/internal-link-locale.ts';
import { canonicalUrl } from '../site-health/url-identity.ts';

const visible = policy.commerce.visible_price;
const dollarCurrencies: Record<string, string> = policy.audits.commerce_shelf.dollar_currencies;

function finitePrice(value: unknown): number | null {
  if ((typeof value !== 'string' && typeof value !== 'number') || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 && number <= 999999999999.99 ? number : null;
}

const GROUPING_MARKS = String.fromCodePoint(0xa0, 0x2009, 0x202f, 0x27, 0x2019);
export const AMOUNT_CHARACTERS = String.raw`\d,.` + GROUPING_MARKS;
const GROUPING_MARK = new RegExp(`[${GROUPING_MARKS}]`, 'u');
const isAmountPunctuation = (char: string) =>
  char === ',' || char === '.' || GROUPING_MARKS.includes(char);

function withoutTrailingPunctuation(raw: string): string {
  let end = raw.length;
  while (end > 0 && isAmountPunctuation(raw.charAt(end - 1))) end -= 1;
  return raw.slice(0, end);
}

function decimalPrice(integer: string, fraction: string, separator: string): number | null {
  const groups = integer.split(separator === '.' ? ',' : '.');
  if (groups.length > 1 && !validGroups(groups)) return null;
  return finitePrice(`${groups.join('')}.${fraction}`);
}

export function localizedPrice(raw: string): number | null {
  const amount = withoutTrailingPunctuation(raw);
  if (GROUPING_MARK.test(amount)) return markGroupedPrice(amount);
  const separator = amount.lastIndexOf('.') > amount.lastIndexOf(',') ? '.' : ',';
  const parts = amount.split(separator);
  const [integer = '', fraction = ''] = parts;
  if (parts.length === 2 && /^\d{1,2}$/u.test(fraction))
    return decimalPrice(integer, fraction, separator);
  if (parts.length > 1) return validGroups(parts) ? finitePrice(parts.join('')) : null;
  return /^\d+$/u.test(amount) ? finitePrice(amount) : null;
}
function markGroupedPrice(amount: string): number | null {
  const [, integer, fraction] = /^([^,.]+)(?:[,.](\d{1,2}))?$/u.exec(amount) ?? [];
  if (integer === undefined) return null;
  const groups = integer.split(GROUPING_MARK);
  if (!validGroups(groups)) return null;
  const digits = groups.join('');
  return finitePrice(fraction === undefined ? digits : `${digits}.${fraction}`);
}
function validGroups(groups: string[]): boolean {
  const [head, ...rest] = groups;
  if (head === undefined || !rest.length) return false;
  if (/^\d{1,3}$/u.test(head) && rest.every((group) => /^\d{3}$/u.test(group))) return true;
  return (
    /^\d{1,2}$/u.test(head) &&
    rest.every((group, index) => /^\d{2}$/u.test(group) || index === rest.length - 1) &&
    /^\d{3}$/u.test(rest.at(-1) ?? '')
  );
}

const positivePrice = (value: unknown) => {
  const price = finitePrice(value);
  return price !== null && price > 0 ? price : null;
};

const escaped = (value: string) => value.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
const markerSource = policy.commerce.price_markers
  .map(([marker = '']) => escaped(marker))
  .join('|');
const visiblePattern = new RegExp(markerSource, 'giu');
const amountCharacter = new RegExp(`[${AMOUNT_CHARACTERS}]`, 'u');
const QUALIFIER_WINDOW = 12;

type Amount = { marker: string; value: number | null; raw: string; start: number; end: number };

function adjacentAmount(text: string, start: number, direction: 1 | -1) {
  let index = start;
  while (index >= 0 && index < text.length && /\s/u.test(text.charAt(index))) index += direction;
  const boundary = index;
  while (index >= 0 && index < text.length && amountCharacter.test(text.charAt(index)))
    index += direction;
  return direction === 1
    ? { raw: text.slice(boundary, index), edge: index }
    : { raw: text.slice(index + 1, boundary + 1), edge: index + 1 };
}

function amountsIn(text: string): Amount[] {
  return [...text.matchAll(visiblePattern)].flatMap((match) => {
    const marker = match[0].toUpperCase();
    const after = adjacentAmount(text, match.index + match[0].length, 1);
    const before = adjacentAmount(text, match.index - 1, -1);
    if (/\d/u.test(after.raw))
      return [
        {
          marker,
          raw: after.raw,
          value: localizedPrice(after.raw),
          start: match.index,
          end: after.edge,
        },
      ];
    if (/\d/u.test(before.raw))
      return [
        {
          marker,
          raw: before.raw,
          value: localizedPrice(before.raw),
          start: before.edge,
          end: match.index + match[0].length,
        },
      ];
    return [];
  });
}

const words = (text: string) =>
  ` ${text
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()} `;
const hasLabel = (text: string, labels: readonly string[]) =>
  labels.some((label) => words(text).includes(` ${label} `));

function qualified(text: string, amount: { start: number; end: number }) {
  const around =
    ` ${text.slice(Math.max(0, amount.start - QUALIFIER_WINDOW), amount.start)} | ${text.slice(amount.end, amount.end + QUALIFIER_WINDOW)} `.toLowerCase();
  return policy.commerce.ambiguous_price_tokens.some((token) => around.includes(token));
}

function qualifiedInContext(context: string, amount: Amount) {
  const at = context.indexOf(amount.raw);
  return at >= 0 && qualified(context, { start: at, end: at + amount.raw.length });
}

const markerCurrency = (marker: string) =>
  policy.commerce.price_markers.find(([value = '']) => value.toUpperCase() === marker)?.[1] ?? '';

export type VisiblePrice = {
  price: number | null;
  price_max: number | null;
  list_price: number | null;
  marker: string;
};
const NO_VISIBLE: VisiblePrice = { price: null, price_max: null, list_price: null, marker: '' };

const separatorSource = visible.range_separators.map(escaped).join('|');
const unmarkedBound = new RegExp(
  `^\\s*(?:${separatorSource})\\s*([${AMOUNT_CHARACTERS}]*\\d[${AMOUNT_CHARACTERS}]*)`,
  'iu',
);

function singleSpan(text: string, amount: Amount) {
  const bound = unmarkedBound.exec(text.slice(amount.end))?.[1];
  if (bound === undefined) return { price: amount.value, price_max: null };
  const high = localizedPrice(bound);
  if (amount.value === null || high === null || high < amount.value) return null;
  return { price: amount.value, price_max: high > amount.value ? high : null };
}

function sellingSpan(text: string, selling: Amount[]) {
  const [first, second] = selling;
  if (selling.length === 1 && first) return singleSpan(text, first);
  if (selling.length !== 2 || !first || !second || first.marker !== second.marker) return null;
  const between = text.slice(first.end, second.start).trim().toLowerCase();
  if (!visible.range_separators.includes(between) || first.value === null || second.value === null)
    return null;
  const low = Math.min(first.value, second.value);
  const high = Math.max(first.value, second.value);
  return { price: low, price_max: high > low ? high : null };
}

function visiblePrice(facts: CatalogFacts): VisiblePrice {
  const { visible_price: text, visible_price_context: context = '' } = facts.commerce;
  const amounts = amountsIn(text);
  const lists = amounts.filter((amount, index) =>
    hasLabel(text.slice(amounts[index - 1]?.end ?? 0, amount.start), visible.list_labels),
  );
  const selling = amounts.filter((amount) => !lists.includes(amount));
  if (selling.some((amount) => qualified(text, amount) || qualifiedInContext(context, amount)))
    return NO_VISIBLE;
  const span = sellingSpan(text, selling);
  const marker = onlyOf([...new Set(selling.map((amount) => amount.marker))]) ?? '';
  const low = positivePrice(span?.price);
  if (!span || low === null) return { ...NO_VISIBLE, marker };
  const listed = [...lists, ...amountsIn(facts.commerce.visible_list_price ?? '')].flatMap(
    (amount) => (amount.marker === marker && amount.value !== null ? [amount.value] : []),
  );
  const list = onlyOf([...new Set(listed)]) ?? null;
  return {
    price: low,
    price_max: span.price_max,
    list_price: list !== null && list > (span.price_max ?? low) ? list : null,
    marker,
  };
}

function localeRegion(locale: string) {
  const [first = '', second] = locale.split('/');
  if (second !== undefined) return first.toUpperCase();
  return /^[a-z]{2}[_-]([a-z]{2})$/iu.exec(first)?.[1]?.toUpperCase() ?? '';
}

function pageRegion(facts: CatalogFacts, url: string): string {
  const self = canonicalUrl(url);
  const declared = facts.hreflang_alternates.find((entry) => canonicalUrl(entry.url, url) === self);
  return (
    [pathLocale(url), facts.accessibility.document_language, declared?.hreflang ?? '']
      .map((locale) => localeRegion(locale.replaceAll('-', '_')))
      .find(Boolean) ?? ''
  );
}

type Stated = { value: string; path: string };

const CURRENCY_SOURCES = [
  'structured_data.product.price_currency',
  'product_meta.product:price:currency',
  'open_graph.og:price:currency',
] as const;

function statedCurrency(facts: CatalogFacts): Stated | null {
  const stated = [
    facts.structured_data.product.price_currency[0],
    facts.product_meta['product:price:currency'],
    facts.open_graph['og:price:currency'],
  ];
  for (const [index, value] of stated.entries()) {
    const code = (value ?? '').trim().toUpperCase();
    if (/^[A-Z]{3}$/u.test(code)) return { value: code, path: CURRENCY_SOURCES[index] ?? '' };
  }
  return null;
}

function shownCurrency(facts: CatalogFacts, url: string, marker: string): string {
  const named = markerCurrency(marker);
  if (named || marker !== '$') return named;
  return dollarCurrencies[pageRegion(facts, url)] ?? '';
}

type MetaPrice = { price: number; list_price: number | null; path: string };

function metaPrice(facts: CatalogFacts): MetaPrice | null {
  const meta = facts.product_meta;
  const regular = positivePrice(meta['product:price:amount']);
  const sale = meta['product:sale_price_dates:end']?.trim()
    ? null
    : positivePrice(meta['product:sale_price:amount']);
  if (sale !== null)
    return {
      price: sale,
      list_price: positivePrice(meta['product:original_price:amount']) ?? regular,
      path: 'product_meta.product:sale_price:amount',
    };
  if (regular !== null)
    return { price: regular, list_price: null, path: 'product_meta.product:price:amount' };
  const tagged = positivePrice(facts.open_graph['og:price:amount']);
  return tagged === null
    ? null
    : { price: tagged, list_price: null, path: 'open_graph.og:price:amount' };
}

function declaredList(facts: CatalogFacts) {
  const listed = facts.structured_data.product.list_price.flatMap(
    (value) => positivePrice(value) ?? [],
  );
  return listed.length ? Math.max(...listed) : null;
}

function statedPrice(facts: CatalogFacts) {
  const declared = facts.structured_data.product.price.flatMap(
    (value) => positivePrice(value) ?? [],
  );
  if (declared.length)
    return {
      price: Math.min(...declared),
      price_max: Math.max(...declared),
      list_price: null,
      path: 'structured_data.product.price',
    };
  const meta = metaPrice(facts);
  return meta && { ...meta, price_max: meta.price };
}

function span(low: number | null, high: number | null, list: number | null) {
  if (low === null) return { price: null, price_max: null, list_price: null };
  const max = high !== null && high > low ? high : null;
  return {
    price: low,
    price_max: max,
    list_price: list !== null && list > (max ?? low) ? list : null,
  };
}

export function productPrice(facts: CatalogFacts, url: string) {
  const shown = visiblePrice(facts);
  const selling = statedPrice(facts) ?? { ...shown, path: 'commerce.visible_price' };
  const list = declaredList(facts) ?? selling.list_price ?? shown.list_price;
  const prices = span(selling.price, selling.price_max, list);
  const currency = statedCurrency(facts) ?? {
    value: shownCurrency(facts, url, shown.marker),
    path: 'commerce.visible_price',
  };
  const paths: Record<string, string> = {};
  if (prices.price !== null) paths.price = selling.path;
  if (currency.value) paths.currency = currency.path;
  return { ...prices, currency: currency.value, paths };
}
