import { attribute, elements, type HtmlNode } from '../../web-evidence/html.ts';
import { scalarText } from '../../text-order.ts';
import { widen } from '../../widen.ts';
import { bounded, isObject, type JsonObject } from './json-ld-values.ts';
import { plainText } from './document-index.ts';
import { analysisPolicy } from './policy.ts';

const state = analysisPolicy.facts.embedded_state;
const CURRENCY_CODES = new Set(Intl.supportedValuesOf('currency'));
const SITE_CURRENCY_KEYS = new Set(state.site_currency_keys);
type OwnPage = { urls: readonly string[]; heading: string };

const emptyProduct = () => ({
  name: widen<string[]>([]),
  price: widen<string[]>([]),
  price_currency: widen<string[]>([]),
  list_price: widen<string[]>([]),
  sku: widen<string[]>([]),
  gtin: widen<string[]>([]),
  brand: widen<string[]>([]),
});
type StateProduct = ReturnType<typeof emptyProduct>;
export const emptyEmbeddedState = (truncated = false) => ({
  truncated,
  currencies: widen<string[]>([]),
  product: emptyProduct(),
});

const wordsOf = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

function pathOf(url: string) {
  const path = URL.parse(url, 'https://relative.invalid/')?.pathname ?? '';
  const segments = path.split('/').filter(Boolean);
  try {
    return segments.map((segment) => decodeURIComponent(segment).toLowerCase());
  } catch {
    return segments.map((segment) => segment.toLowerCase());
  }
}

function endsWithPath(url: string, stated: string[]) {
  const tail = pathOf(url).slice(-stated.length);
  return tail.length === stated.length && tail.every((part, index) => part === stated[index]);
}

function read(object: JsonObject, keys: readonly string[], nested: readonly string[] = []) {
  for (const key of keys) {
    const value = object[key];
    const found = isObject(value) ? nested.map((name) => value[name]) : [value];
    const text = found.map((entry) => scalarText(entry).trim()).find(Boolean);
    if (text) return bounded(text, analysisPolicy.structured_data.product_max_value_chars);
  }
  return '';
}

function isOwn(name: string, url: string, page: OwnPage) {
  const named = wordsOf(name);
  const heading = wordsOf(page.heading);
  if (!named.length) return false;
  if (!url) return named.join(' ') === heading.join(' ');
  const stated = pathOf(url);
  return (
    stated.length > 0 &&
    page.urls.some((own) => endsWithPath(own, stated)) &&
    named.every((word) => heading.includes(word))
  );
}

function ownProduct(object: JsonObject, page: OwnPage) {
  const keys = state.product_keys;
  const name = read(object, keys.name);
  const url = read(object, keys.url);
  if (!name || !isOwn(name, url, page)) return null;
  const price = read(object, keys.price, state.amount_keys);
  if (!price && !url) return null;
  const nestedCurrency = keys.price
    .map((key) => object[key])
    .filter(isObject)
    .map((value) => read(value, state.currency_keys))
    .find(Boolean);
  return {
    name,
    price,
    price_currency: currencyCode(nestedCurrency ?? read(object, keys.price_currency)),
    list_price: read(object, keys.list_price, state.amount_keys),
    sku: read(object, keys.sku),
    gtin: read(object, keys.gtin),
    brand: read(object, keys.brand, ['name']),
  } satisfies Record<keyof StateProduct, string>;
}

const currencyCode = (value: string) => {
  const code = value.toUpperCase();
  return CURRENCY_CODES.has(code) ? code : '';
};

function siteCurrencies(key: string, value: unknown): string[] {
  if (!SITE_CURRENCY_KEYS.has(key)) return [];
  return (Array.isArray(value) ? value : [value]).map((entry: unknown) =>
    currencyCode(isObject(entry) ? read(entry, state.currency_keys) : scalarText(entry).trim()),
  );
}

function documents(root: HtmlNode): unknown[] | null {
  const parsed: unknown[] = [];
  let chars = 0;
  for (const script of elements(root, 'script')) {
    if (attribute(script, 'type').trim().toLowerCase() !== 'application/json') continue;
    const body = plainText(script);
    chars += body.length;
    if (chars > state.max_chars) return null;
    try {
      parsed.push(JSON.parse(body));
    } catch {
      continue;
    }
  }
  return parsed;
}

const addTo = (values: string[], value: string) => {
  if (value && !values.includes(value) && values.length < state.max_values) values.push(value);
};

export function embeddedState(root: HtmlNode, page: OwnPage) {
  const found = emptyEmbeddedState();
  const pending = documents(root);
  if (!pending) return emptyEmbeddedState(true);
  let nodes = 0;
  while (pending.length) {
    const node = pending.pop();
    if (typeof node !== 'object' || node === null) continue;
    if (++nodes > state.max_nodes) return emptyEmbeddedState(true);
    for (const [key, value] of Object.entries(node)) {
      pending.push(value);
      for (const code of siteCurrencies(key, value)) addTo(found.currencies, code);
    }
    const own = isObject(node) ? ownProduct(node, page) : null;
    if (!own) continue;
    const product = found.product;
    addTo(product.name, own.name);
    addTo(product.price, own.price);
    addTo(product.price_currency, own.price_currency);
    addTo(product.list_price, own.list_price);
    addTo(product.sku, own.sku);
    addTo(product.gtin, own.gtin);
    addTo(product.brand, own.brand);
  }
  return found;
}
