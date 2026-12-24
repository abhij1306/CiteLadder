import { attribute, elements, parentElement, type HtmlElement } from '../../web-evidence/html.ts';
import { policy } from '../../config.ts';
import {
  contains,
  elementPositions,
  elementsBelow,
  inherited,
  nearest,
  ownAttributes,
  plainText,
} from './document-index.ts';
import { squash } from './policy.ts';
import {
  isCompleteText,
  outsideContainers,
  regionText,
  regionTextOutside,
  type PageScope,
} from './regions.ts';
import { widen } from '../../widen.ts';

const MAX_BREADCRUMBS = policy.site_health.architecture.max_breadcrumb_items;
const PRICE = /(?:[$£€₹]|AUD|USD|CAD|NZD|GBP|EUR|INR)\s*\d/u;
const visible = policy.commerce.visible_price;
const AVAILABILITY =
  /\b(?:in stock|out of stock|sold out|pre-?order|backorder(?:ed)?|(?:un)?available for (?:order|purchase|pickup))\b/iu;
const PRODUCT_TOKENS = ['product-card', 'product_card', 'productgrid', 'product-tile'];
const CATEGORY_TOKENS = ['subcategory', 'category-card', 'department', 'collection-card'];
const PRODUCT_SEGMENTS = new Set(['product', 'products']);

type Link = { url: string; title: string };
export function emptyCommerceFacts() {
  return {
    breadcrumbs: widen<string[]>([]),
    breadcrumb_links: widen<Link[]>([]),
    product_cards: widen<Link[]>([]),
    category_links: widen<Link[]>([]),
    category_role: 'unknown',
    visible_price: '',
    visible_list_price: '',
    visible_availability: '',
  };
}

const resolve = (href: string, base: string) => {
  try {
    return new URL(href, base).href.slice(0, 2048);
  } catch {
    return '';
  }
};
function linkRows(limit: number) {
  const rows: Link[] = [];
  const seen = new Set<string>();
  const add = (row: Link) => {
    const key = `${row.url}\n${row.title}`;
    if (rows.length >= limit || seen.has(key)) return;
    seen.add(key);
    rows.push(row);
  };
  return { rows, add };
}

const nearby = (test: (node: HtmlElement) => boolean) => (node: HtmlElement) => {
  let current: HtmlElement | null = node;
  for (let depth = 0; depth < 4 && current; depth++) {
    if (test(current)) return true;
    current = parentElement(current);
  }
  return false;
};
const cardTokens = (tokens: readonly string[]) =>
  ownAttributes((node) => {
    const own = ['class', 'id', 'role', 'data-testid']
      .map((name) => attribute(node, name).toLowerCase())
      .join(' ');
    return tokens.some((token) => own.includes(token));
  });
const insideProductCard = nearby(cardTokens(PRODUCT_TOKENS));
const insideCategoryCard = nearby(cardTokens(CATEGORY_TOKENS));

function isProductPath(href: string) {
  const path = href.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/iu, '').split(/[?#]/u)[0] ?? '';
  return path.split('/').some((segment) => PRODUCT_SEGMENTS.has(segment.trim().toLowerCase()));
}
export const isBreadcrumb = ownAttributes(
  (node) =>
    attribute(node, 'class').toLowerCase().includes('breadcrumb') ||
    ['breadcrumb', 'Breadcrumb'].includes(attribute(node, 'aria-label')),
);
const insideBreadcrumb = nearby(isBreadcrumb);

function breadcrumbs(page: PageScope) {
  const values: string[] = [];
  const { rows: links, add } = linkRows(MAX_BREADCRUMBS);
  for (const trail of [...elements(page.root)].filter(isBreadcrumb).slice(0, 4)) {
    const items = [...elements(trail)]
      .filter((item) => item !== trail && ['a', 'li', 'span'].includes(item.tagName))
      .slice(0, MAX_BREADCRUMBS * 4);
    for (const item of items) {
      const text = plainText(item).slice(0, 255);
      if (text && !values.includes(text) && values.length < MAX_BREADCRUMBS) values.push(text);
      const href = attribute(item, 'href').trim();
      if (href) add({ url: resolve(href, page.baseUrl), title: text });
      if (values.length >= MAX_BREADCRUMBS && links.length >= MAX_BREADCRUMBS)
        return { values, links };
    }
  }
  return { values, links };
}

function cards(page: PageScope) {
  const products = linkRows(200);
  const categories = linkRows(100);
  for (const anchor of elements(page.region, 'a')) {
    const href = attribute(anchor, 'href').trim();
    const title = plainText(anchor).slice(0, 512);
    if (!href || !title || insideBreadcrumb(anchor)) continue;
    const product = insideProductCard(anchor) || isProductPath(href);
    if (product || insideCategoryCard(anchor))
      (product ? products : categories).add({ url: resolve(href, page.baseUrl), title });
  }
  return { products: products.rows, categories: categories.rows };
}

const ownTokens = (tokens: readonly string[]) =>
  ownAttributes((node) => {
    const own = ['class', 'id', 'itemprop', 'data-testid']
      .map((name) => attribute(node, name).toLowerCase())
      .join(' ');
    return tokens.some((token) => own.includes(token));
  });
const isPriceElement = ownTokens(visible.element_tokens);
const isExcludedPrice = ownTokens(visible.excluded_tokens);
const isListPrice = ownTokens(visible.list_tokens);
const listPart = (node: HtmlElement) => STRUCK.has(node.tagName) || isListPrice(node);

const STRUCK = new Set(['s', 'del', 'strike']);
const listParts = elementPositions(listPart);
const enclosingList = nearest(listPart);

function pricedText(
  read: (node: HtmlElement) => string,
  scopeOf: (node: HtmlElement) => HtmlElement | null,
) {
  const unpriced = new Map<HtmlElement | null, HtmlElement>();
  return (node: HtmlElement) => {
    const scope = scopeOf(node);
    const searched = unpriced.get(scope);
    if (searched && contains(searched, node)) return '';
    const text = read(node);
    const price = squash(text);
    if (PRICE.test(price)) return price;
    if (isCompleteText(text)) unpriced.set(scope, node);
    return '';
  };
}

function listPriceText(node: HtmlElement) {
  const priceText = pricedText(
    (part) => regionText(part),
    () => node,
  );
  for (const part of elementsBelow(node)) {
    const text = listPart(part) ? priceText(part) : '';
    if (text) return text;
  }
  return '';
}

function priceElement(page: PageScope) {
  const priceText = pricedText((node) => regionTextOutside(node, listParts), enclosingList);
  const shielded = inherited(
    (node) => STRUCK.has(node.tagName) || isExcludedPrice(node),
    page.region,
  );
  for (const node of elements(page.region)) {
    if (node === page.region || !isPriceElement(node) || listPart(node)) continue;
    if (!outsideContainers(node, page.cards) || shielded(node)) continue;
    const text = priceText(node);
    if (text) return { node, text, list: listPriceText(node) };
  }
  return null;
}

function visiblePrice(page: PageScope) {
  const found = priceElement(page);
  if (!found) return { visible_price: '', visible_list_price: '', visible_price_context: '' };
  const parent = parentElement(found.node);
  const context = parent ? squash(regionText(parent)) : found.text;
  return {
    visible_price: found.text.slice(0, visible.text_max_chars),
    visible_list_price: found.list.slice(0, visible.text_max_chars),
    visible_price_context: context.slice(0, visible.text_max_chars),
  };
}

export function commerceFacts(page: PageScope) {
  const trail = breadcrumbs(page);
  const { products, categories } = cards(page);
  const text = regionText(page.region, page.cards);
  let role = 'unknown';
  if (products.length) role = 'leaf';
  else if (categories.length) role = 'hub';
  return {
    breadcrumbs: trail.values,
    breadcrumb_links: trail.links,
    product_cards: products,
    category_links: categories,
    category_role: role,
    ...visiblePrice(page),
    visible_availability: AVAILABILITY.exec(text)?.[0].slice(0, 64) ?? '',
  };
}
