import { getDomain } from 'tldts';
import { fragmentText } from '../web-evidence/html.ts';
import { z } from 'zod';
import { policy } from '../config.ts';
import { onlyOf } from '../lists.ts';
import { jsonObject, record, strings } from '../db/json.ts';
import { catalogFactsSchema, type CatalogFacts } from '../site-health/analysis/catalog-facts.ts';
import { canonicalUrl } from '../site-health/url-identity.ts';
import type { CatalogVariant } from './catalog-rows.ts';
import { productPrice } from './projection-prices.ts';
import { productAttributes, productGtin, productImage, statedField } from './projection-stated.ts';

export { AMOUNT_CHARACTERS, localizedPrice } from './projection-prices.ts';

export const readFacts = (value: unknown): CatalogFacts =>
  catalogFactsSchema.parse(jsonObject(value, 'site_fetch_artifacts.normalized_facts'));
const indexNames = new Set<string>(policy.commerce.breadcrumb_index_names);
export const categoryKey = (name: string) => name.trim().toLowerCase().replaceAll(/\s+/gu, ' ');
export const UNCATEGORIZED_KEY = 'uncategorized';
const named = (name: string) => /[\p{L}\p{N}]/u.test(name);
export const isCategoryName = (name: string) =>
  named(name) && categoryKey(name) !== UNCATEGORIZED_KEY && !indexNames.has(categoryKey(name));

const site = (url: string) => getDomain(url, { allowPrivateDomains: true });

export function pageIdentity(
  facts: Pick<CatalogFacts, 'canonical_url'>,
  base: string,
): string | null {
  const declared = facts.canonical_url ? canonicalUrl(facts.canonical_url, base) : null;
  const domain = site(base);
  return declared && domain && site(declared) === domain ? declared : canonicalUrl(base);
}

export function productAlias(value: string): string {
  const url = new URL(value);
  const [, path] = /^\/collections\/[^/]+(\/products\/[^/]+)\/?$/u.exec(url.pathname) ?? [];
  if (path === undefined) return '';
  url.pathname = path;
  url.search = '';
  return url.href;
}

const pageSchema = z.object({
  title: z.string(),
  sku: z.string(),
  gtin: z.string(),
  price: z.number().nullable(),
  url: z.string(),
  price_max: z.number().nullable().optional(),
  list_price: z.number().nullable().optional(),
  group_id: z.string().optional(),
  image_url: z.string().optional(),
});
export type CatalogPage = z.output<typeof pageSchema> & CatalogVariant;
export function productPages(variants: unknown): CatalogPage[] {
  return Array.isArray(variants)
    ? variants.flatMap((row) => {
        const parsed = pageSchema.safeParse(row);
        return parsed.success ? [parsed.data] : [];
      })
    : [];
}
export const pageUrls = (variants: unknown) =>
  productPages(variants).flatMap((page) => (page.url ? [page.url] : []));

export const PRODUCT_FIELDS = [
  'canonical_url',
  'name',
  'description',
  'brand',
  'price',
  'currency',
  'sku',
  'gtin',
  'mpn',
  'variants',
  'attributes',
  'image_count',
  'image_url',
] as const;
type ProductField = (typeof PRODUCT_FIELDS)[number];

const plainText = (value: string) => {
  const text = fragmentText(value);
  return /[<&]/u.test(text) ? fragmentText(text) : text;
};

const SEPARATOR = /(?<!\s)\s+[-–—|]\s+(?![^()[\]]*[)\]])/u;
function undoubled(title: string) {
  const parts = title.split(SEPARATOR).map((part) => part.trim());
  const kept = parts.filter(
    (part, index) => !index || part.toLowerCase() !== parts[index - 1]!.toLowerCase(),
  );
  return kept.length === parts.length ? title : kept.join(' - ');
}

const projection = policy.commerce.projection;
const hiddenName = (name: string) =>
  projection.hidden_name_markers.some((marker) => name.toLowerCase().includes(marker));
const nameWords = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

function pageHeading(facts: CatalogFacts) {
  const heading = facts.headings.h1_texts[0] ?? '';
  const name = onlyOf(facts.embedded_state.product.name) ?? '';
  const words = nameWords(heading);
  const named = nameWords(name);
  const lead = words.slice(0, words.length - named.length);
  const repeats =
    lead.length > 0 &&
    words.slice(lead.length).join(' ') === named.join(' ') &&
    lead.every((word, index) => named[index] === word);
  return repeats ? name : heading;
}

const productTitle = (facts: CatalogFacts) =>
  undoubled(
    plainText(facts.structured_data.product.name[0] ?? '') || pageHeading(facts) || facts.title,
  );

const hasPhrase = (text: string, phrases: readonly string[]) => {
  const spaced = ` ${nameWords(text).join(' ')} `;
  return phrases.some((phrase) => spaced.includes(` ${nameWords(phrase).join(' ')} `));
};
const namesLine = (text: string) => hasPhrase(text, projection.line_terms);

function subBrand(base: string, brand: string) {
  const own = nameWords(brand);
  const words = nameWords(base);
  return (
    own.length > 0 &&
    words.length > own.length &&
    own.every((word, index) => words[index] === word) &&
    words.slice(own.length).some((word) => projection.sub_brand_terms.includes(word))
  );
}

function headedSource(facts: CatalogFacts, title: string, brand: string) {
  const words = new Set(nameWords(title));
  const heading = pageHeading(facts).trim();
  const headed = nameWords(heading);
  const fits =
    headed.length > 0 &&
    headed.every((word) => words.has(word)) &&
    headed.join(' ') !== nameWords(brand).join(' ');
  return fits ? heading : title;
}

function baseName(base: string, next: string | undefined, brand: string) {
  if (!next) return base;
  if (nameWords(base).join(' ') === nameWords(brand).join(' ')) return `${base} ${next}`;
  return subBrand(base, brand) ? `${base} - ${next}` : base;
}

function productName(facts: CatalogFacts, title: string, brand: string) {
  const [base = '', ...rest] = headedSource(facts, title, brand)
    .split(SEPARATOR)
    .map((part) => part.trim());
  const name = baseName(base, rest[0], brand);
  const tail = name === base ? rest : rest.slice(1);
  if (namesLine(name)) return name;
  const line = tail.find((part) => namesLine(part));
  return line ? `${name} - ${line}` : name;
}

const productDescription = (facts: CatalogFacts) =>
  plainText(facts.structured_data.product.description[0] ?? '') ||
  plainText(facts.meta_description);

function productBrand(declared: string, ownBrand: string) {
  if (!ownBrand || !declared) return ownBrand || declared;
  return hasPhrase(declared, [ownBrand]) ? ownBrand : declared;
}

export function productFacts(facts: CatalogFacts, url: string, ownBrand = '') {
  const p = facts.structured_data.product;
  const { price, price_max, list_price, currency, paths } = productPrice(facts, url);
  const evidencePaths: Record<string, string> = { ...paths };
  const declared = statedField(facts, {
    name: 'brand',
    structured: plainText(p.brand[0] ?? ''),
    meta: 'product:brand',
  });
  const brand = productBrand(declared.value, ownBrand);
  if (brand) evidencePaths.brand = brand === ownBrand ? 'project.brand_name' : declared.path;
  const stated = statedField(facts, {
    name: 'sku',
    structured: (p.sku[0] ?? '').trim(),
    meta: 'product:retailer_item_id',
  });
  if (stated.value) evidencePaths.sku = stated.path;
  const title = productTitle(facts);
  const sku = stated.value,
    { value: gtin, path: gtinPath } = productGtin(facts);
  if (gtin) evidencePaths.gtin = gtinPath;
  const image_url = productImage(facts, { fetched: facts.delivery.final_url || url, url });
  const group_id = p.group_id[0] ?? '';
  const values = {
    canonical_url: url,
    name: productName(facts, title, brand),
    description: productDescription(facts),
    brand,
    price,
    currency,
    sku,
    gtin,
    mpn: p.mpn[0] || '',
    variants: [{ title, sku, gtin, price, url, price_max, list_price, group_id, image_url }],
    attributes: productAttributes(facts),
    image_count: p.image_count,
    image_url,
  } satisfies Record<ProductField, unknown>;
  return {
    values,
    evidencePaths,
    identified: Boolean(values.sku || values.gtin || values.mpn || (values.name && price !== null)),
  };
}

const pathSegments = (url: string) =>
  new URL(url).pathname.toLowerCase().split('/').filter(Boolean);

export function excludedPage(
  facts: CatalogFacts,
  url: string,
  values: { name: string; variants: { title: string }[] },
): 'collection' | 'hidden' | null {
  const names = [values.name, ...values.variants.map((variant) => variant.title)];
  const segments = pathSegments(url);
  const handle = segments.at(-1) ?? '';
  const collection =
    segments.some((segment) => projection.collection_path_segments.includes(segment)) &&
    !segments.some((segment) => projection.product_path_segments.includes(segment));
  if (collection) return 'collection';
  const hidden =
    facts.robots.noindex ||
    names.some(hiddenName) ||
    [...names, handle].some((name) => hasPhrase(name, projection.non_product_terms));
  return hidden ? 'hidden' : null;
}

const shownCategory = (name: string) => isCategoryName(name) && !hiddenName(name);

export function categoryTitle(facts: CatalogFacts, fallback: string): string {
  const crumb = facts.commerce.breadcrumbs.findLast(shownCategory);
  const own = [facts.commerce.breadcrumbs.at(-1), facts.headings.h1_texts[0], facts.title];
  if (own.some((name) => hiddenName(name ?? ''))) return '';
  const heading = facts.headings.h1_texts.find(shownCategory);
  const title = (facts.title || fallback).split(/\||–|—|·|»| - /u)[0]!.trim();
  return (crumb || heading || (shownCategory(title) ? title : '')).trim().slice(0, 255);
}

export function breadcrumbParent(facts: CatalogFacts, name: string): string {
  const crumbs = facts.commerce.breadcrumbs.filter(
    (crumb) => shownCategory(crumb) && !indexNames.has(categoryKey(crumb)),
  );
  const position = crumbs.findLastIndex((crumb) => categoryKey(crumb) === categoryKey(name));
  return position > 0 ? crumbs[position - 1]!.trim().replaceAll(/\s+/gu, ' ').slice(0, 255) : '';
}

export function productCategories(facts: CatalogFacts, url: string, aliases: string[]) {
  const path = breadcrumbPath(facts, url, aliases);
  return {
    names: [...new Set([...facts.structured_data.product.category, ...path])].filter(
      (name) => shownCategory(name) && !indexNames.has(categoryKey(name)),
    ),
    path,
  };
}

function breadcrumbPath(facts: CatalogFacts, url: string, aliases: string[]): string[] {
  const crumbs = facts.commerce.breadcrumbs
    .map((value) => value.trim().replaceAll(/\s+/gu, ' '))
    .filter(named);
  const ownUrls = new Set([url, ...aliases].flatMap((value) => canonicalUrl(value) ?? []));
  const base = aliases.find(Boolean) || url;
  let cursor = 0;
  const linked = new Set<number>();
  for (const link of facts.commerce.breadcrumb_links) {
    const position = crumbs.findIndex(
      (crumb, index) => index >= cursor && categoryKey(crumb) === categoryKey(link.title),
    );
    if (position < 0) continue;
    cursor = position + 1;
    const target = canonicalUrl(link.url, base);
    if (target && !ownUrls.has(target) && !ownUrls.has(productAlias(target))) linked.add(position);
  }
  return crumbs
    .slice(1, linked.has(crumbs.length - 1) ? undefined : -1)
    .filter((name) => shownCategory(name) && !indexNames.has(categoryKey(name)));
}

export function shelfLinks(facts: CatalogFacts, base: string): string[] {
  const cards = facts.commerce.product_cards.filter((link) => link.url.trim());
  const links = cards.length ? cards : facts.links.anchors.filter((link) => link.region === 'main');
  return [...new Set(links.flatMap((link) => canonicalUrl(link.url, base) ?? []))];
}

const CATALOG_MODELS = new Set<string>(policy.discovery.constants.commerce_business_models);
const KNOWN_MODELS = new Set<string>(policy.discovery.constants.business_models);

export function catalogApplicability(
  businessContext: unknown,
): 'applicable' | 'not_applicable' | 'unknown' {
  const context = record(businessContext);
  const models = [context.business_model, ...strings(context.secondary_business_models)];
  if (models.some((model) => typeof model === 'string' && CATALOG_MODELS.has(model)))
    return 'applicable';
  const primary = context.business_model;
  return typeof primary === 'string' && KNOWN_MODELS.has(primary) ? 'not_applicable' : 'unknown';
}

export function sellsCatalog(businessContext: unknown): boolean {
  return catalogApplicability(businessContext) === 'applicable';
}
