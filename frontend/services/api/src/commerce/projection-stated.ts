import { policy } from '../config.ts';
import { onlyOf } from '../lists.ts';
import type { CatalogFacts } from '../site-health/analysis/catalog-facts.ts';

const stated = policy.commerce.projection.stated;
const IMAGE_URL_MAX_CHARS = 2048;
const GTIN_LENGTHS = new Set([8, 12, 13, 14]);
const SCHEMA_IRI = /^(?:(?:https?:)?\/\/schema\.org\/|schema:)/iu;

const first = (values: readonly (string | undefined)[]) =>
  values.map((value) => (value ?? '').trim()).find(Boolean) ?? '';

function statedImage(value: string, pageUrl: string) {
  const image = value ? URL.parse(value, pageUrl) : null;
  return image && /^https?:$/u.test(image.protocol) && image.href.length <= IMAGE_URL_MAX_CHARS
    ? image.href
    : '';
}

const sameText = (left = '', right = '') =>
  Boolean(left.trim()) && left.trim().toLowerCase() === right.trim().toLowerCase();

export function productImage(facts: CatalogFacts, page: { fetched: string; url: string }) {
  const og = facts.open_graph;
  const siteDefault = sameText(og['og:title'], og['og:site_name']);
  const tagged = siteDefault
    ? []
    : [
        og['og:image'],
        og['og:image:secure_url'],
        og['og:image:url'],
        facts.twitter['twitter:image'],
        facts.twitter['twitter:image:src'],
      ];
  const own = new Set([page.fetched, page.url].map((value) => URL.parse(value)?.href));
  return (
    [...facts.structured_data.product.images, ...tagged]
      .map((value) => statedImage((value ?? '').trim(), page.fetched))
      .find((image) => image && !own.has(image)) ?? ''
  );
}

function validGtin(value: string) {
  if (!/^\d+$/u.test(value) || !GTIN_LENGTHS.has(value.length)) return false;
  const body = Array.from(value.slice(0, -1)).reverse();
  const sum = body.reduce((total, digit, index) => total + Number(digit) * (index % 2 ? 1 : 3), 0);
  return (10 - (sum % 10)) % 10 === Number(value.at(-1));
}

export function productGtin(facts: CatalogFacts) {
  const structured = facts.structured_data.product.gtin.map((value) => value.trim());
  const state = [onlyOf(facts.embedded_state.product.gtin) ?? ''];
  const declared = structured.find(validGtin);
  return declared
    ? { value: declared, path: 'structured_data.product.gtin' }
    : { value: state.find(validGtin) ?? '', path: 'embedded_state.product.gtin' };
}

type Vocabulary = { members: readonly string[]; phrases: Readonly<Record<string, string>> };

function vocabularyName(value: string, vocabulary: Vocabulary) {
  const text = value.trim();
  const squashed = text
    .replace(SCHEMA_IRI, '')
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, '');
  const phrase = text
    .toLowerCase()
    .replaceAll(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  return (
    vocabulary.members.find((member) => member.toLowerCase() === squashed) ??
    new Map(Object.entries(vocabulary.phrases)).get(phrase) ??
    text
  );
}

export function statedField(
  facts: CatalogFacts,
  field: { structured: string; meta: string; name: 'brand' | 'sku' },
) {
  const state = onlyOf(facts.embedded_state.product[field.name]) ?? '';
  const sources = [
    { value: field.structured, path: `structured_data.product.${field.name}` },
    { value: (facts.product_meta[field.meta] ?? '').trim(), path: `product_meta.${field.meta}` },
    { value: state, path: `embedded_state.product.${field.name}` },
  ];
  return sources.find((source) => source.value) ?? { value: '', path: '' };
}

function availability(facts: CatalogFacts) {
  const declared = facts.structured_data.product.availability.map((value) => value.trim());
  const fallback = first([
    facts.product_meta['product:availability'],
    facts.open_graph['og:availability'],
  ]);
  const values = [...declared, ...(declared.some(Boolean) ? [] : [fallback])].filter(Boolean);
  return [...new Set(values.map((value) => vocabularyName(value, stated.availability)))];
}

function statedNumber(values: string[], valid: (value: number) => boolean) {
  return values
    .map((value) => value.trim())
    .filter(Boolean)
    .map(Number)
    .find(valid);
}

export function productAttributes(facts: CatalogFacts) {
  const p = facts.structured_data.product;
  const condition = first([p.condition[0], facts.product_meta['product:condition']]);
  const texts = { color: first(p.color), material: first(p.material), gender: first(p.gender) };
  const attributes: Record<string, string | number | string[]> = {
    availability: availability(facts),
    rating: statedNumber(p.rating, (value) => value >= 0 && value <= stated.rating_scale) ?? '',
    review_count:
      statedNumber(p.review_count, (value) => Number.isInteger(value) && value >= 0) ?? '',
    ...texts,
    condition: condition && vocabularyName(condition, stated.condition),
    product_id: first(p.product_id),
  };
  return Object.fromEntries(
    Object.entries(attributes).filter(([, value]) =>
      Array.isArray(value) ? value.length > 0 : value !== '',
    ),
  );
}
