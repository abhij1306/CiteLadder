import {
  attribute,
  elements,
  parentElement,
  textContent,
  type HtmlElement,
} from '../../web-evidence/html.ts';
import { policy } from '../../config.ts';
import { squash } from './policy.ts';
import { outsideContainers, regionText, type PageScope } from './regions.ts';
import { widen } from '../../widen.ts';

const MAX_BREADCRUMBS = policy.site_health.architecture.max_breadcrumb_items;
const PRICE =
  /(?:(?:CA|US|AU|NZ|C|A)?\$|[£€₹]|AUD|USD|CAD|NZD|GBP|EUR|INR)\s*\d[\d,.]*(?:\.\d{1,2})?/u;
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
const appendUnique = (rows: Link[], row: Link, limit: number) => {
  if (rows.length < limit && !rows.some((item) => item.url === row.url && item.title === row.title))
    rows.push(row);
};
function ancestorTokens(node: HtmlElement) {
  const values: string[] = [];
  let current: HtmlElement | null = node;
  for (let depth = 0; depth < 4 && current; depth++) {
    values.push(
      ...['class', 'id', 'role', 'data-testid'].map((name) =>
        attribute(current!, name).toLowerCase(),
      ),
    );
    current = parentElement(current);
  }
  return values.join(' ');
}
function isProductPath(href: string) {
  const path = href.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/iu, '').split(/[?#]/u)[0] ?? '';
  return path.split('/').some((segment) => PRODUCT_SEGMENTS.has(segment.trim().toLowerCase()));
}
export const isBreadcrumb = (node: HtmlElement) =>
  attribute(node, 'class').toLowerCase().includes('breadcrumb') ||
  ['breadcrumb', 'Breadcrumb'].includes(attribute(node, 'aria-label'));

function insideBreadcrumb(node: HtmlElement) {
  let current: HtmlElement | null = node;
  for (let depth = 0; depth < 4 && current; depth++) {
    if (isBreadcrumb(current)) return true;
    current = parentElement(current);
  }
  return false;
}

function breadcrumbs(page: PageScope) {
  const values: string[] = [];
  const links: Link[] = [];
  for (const trail of [...elements(page.root)].filter(isBreadcrumb).slice(0, 4)) {
    const items = [...elements(trail)]
      .filter((item) => item !== trail && ['a', 'li', 'span'].includes(item.tagName))
      .slice(0, MAX_BREADCRUMBS * 4);
    for (const item of items) {
      const text = textContent(item).slice(0, 255);
      if (text && !values.includes(text) && values.length < MAX_BREADCRUMBS) values.push(text);
      const href = attribute(item, 'href').trim();
      if (href)
        appendUnique(links, { url: resolve(href, page.baseUrl), title: text }, MAX_BREADCRUMBS);
      if (values.length >= MAX_BREADCRUMBS && links.length >= MAX_BREADCRUMBS)
        return { values, links };
    }
  }
  return { values, links };
}

function cards(page: PageScope) {
  const products: Link[] = [];
  const categories: Link[] = [];
  for (const anchor of elements(page.region, 'a')) {
    const href = attribute(anchor, 'href').trim();
    const label = textContent(anchor);
    if (!href || !label || insideBreadcrumb(anchor)) continue;
    const row = { url: resolve(href, page.baseUrl), title: label.slice(0, 512) };
    const tokens = ancestorTokens(anchor);
    if (PRODUCT_TOKENS.some((token) => tokens.includes(token)) || isProductPath(href))
      appendUnique(products, row, 200);
    else if (CATEGORY_TOKENS.some((token) => tokens.includes(token)))
      appendUnique(categories, row, 100);
  }
  return { products, categories };
}

const ownTokens = (node: HtmlElement) =>
  ['class', 'id', 'itemprop', 'data-testid']
    .map((name) => attribute(node, name).toLowerCase())
    .join(' ');
const hasToken = (node: HtmlElement, tokens: readonly string[]) => {
  const own = ownTokens(node);
  return tokens.some((token) => own.includes(token));
};
const listPart = (node: HtmlElement) =>
  STRUCK.has(node.tagName) || hasToken(node, visible.list_tokens);

const STRUCK = new Set(['s', 'del', 'strike']);

function shielded(node: HtmlElement, region: PageScope['region']) {
  for (let current = parentElement(node); current && current !== region;) {
    if (STRUCK.has(current.tagName) || hasToken(current, visible.excluded_tokens)) return true;
    current = parentElement(current);
  }
  return false;
}

function priceElement(page: PageScope) {
  for (const node of elements(page.region)) {
    if (node === page.region || !hasToken(node, visible.element_tokens) || listPart(node)) continue;
    if (hasToken(node, visible.excluded_tokens)) continue;
    if (!outsideContainers(node, page.cards) || shielded(node, page.region)) continue;
    const lists = new Set([...elements(node)].filter((part) => part !== node && listPart(part)));
    const text = squash(regionText(node, lists));
    if (PRICE.test(text)) {
      const list = [...lists]
        .map((part) => squash(regionText(part)))
        .find((value) => PRICE.test(value));
      return { node, text, list: list ?? '' };
    }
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
