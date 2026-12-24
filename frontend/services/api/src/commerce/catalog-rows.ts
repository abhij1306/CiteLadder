import type { ApiErrorCode } from '@citeladder/contracts/error-codes';
import { z } from 'zod';

import { policy } from '../config.ts';
import { fitsIndexKey } from '../db/index-key.ts';
import { ApiError } from '../errors.ts';
import { canonicalUrl } from '../site-health/url-identity.ts';
import { MarkupLimitError } from '../web-evidence/html.ts';
import { categoryKey, isCategoryName } from './projection-facts.ts';
import { boundedText } from './shelf-parsing.ts';

const limits = policy.commerce.catalog_sources;

const amount = z.number().nonnegative().max(999999999999.99);
export const catalogValuesSchema = z
  .object({
    canonical_url: z
      .url()
      .refine((value) => canonicalUrl(value) !== null, 'Unsupported product URL')
      .refine((value) => fitsIndexKey(canonicalUrl(value) ?? value), 'Product URL is too long'),
    name: z.string().max(512),
    description: z.string().max(policy.commerce.edit.description_max_chars),
    brand: z.string().max(255),
    price: amount,
    price_max: amount,
    currency: z.string().regex(/^[A-Z]{3}$/u, 'Currency must be a three-letter code'),
    sku: z.string().max(255),
    gtin: z.string().max(64),
    mpn: z.string().max(255),
    image_url: z.url({ protocol: /^https?$/u }).max(2048),
    image_count: z.number().int().nonnegative(),
  })
  .partial();
export type CatalogValues = z.output<typeof catalogValuesSchema>;

export type CatalogVariant = {
  title: string;
  sku: string;
  gtin: string;
  price: number | null;
  url: string;
};

export type CategoryPath = readonly string[];

export type CatalogItem =
  | {
      kind: 'item';
      row_number: number;
      values: CatalogValues;
      variants: CatalogVariant[];
      paths: CategoryPath[];
    }
  | { kind: 'rejected'; row_number: number; detail: string };

export class RowError extends Error {}

export function refuse(message: string, code: ApiErrorCode = 'commerce_invalid'): never {
  throw new ApiError(422, message, { code });
}

export const text = (value: unknown): string => {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
};

export function parsePrice(value: string): { amount: number; currency: string } {
  const match = /^(?:([A-Z]{3})\s+)?(\d{1,12}(?:\.\d{1,2})?)(?:\s+([A-Z]{3}))?$/u.exec(
    value.trim().toUpperCase(),
  );
  if (!match)
    throw new RowError(
      `Price "${boundedText(value, 40)}" is not a number with an optional currency code`,
    );
  const [, before, number, after] = match;
  if (before && after && before !== after) throw new RowError('Price names two currencies');
  return { amount: Number(number), currency: before ?? after ?? '' };
}

export const imageCount = (links: readonly string[]) =>
  new Set(links.map((link) => link.trim()).filter(Boolean)).size;

function categoryPath(value: string): CategoryPath {
  const segments = value
    .split('>')
    .map((segment) => segment.trim().replaceAll(/\s+/gu, ' '))
    .filter(isCategoryName);
  if (segments.some((segment) => segment.length > 255))
    throw new RowError('A category name is longer than 255 characters');
  if (segments.length > limits.category_depth_max)
    throw new RowError(`A category path is deeper than ${limits.category_depth_max} levels`);
  return segments;
}

export function pathsOf(values: readonly string[]): CategoryPath[] {
  const paths = new Map<string, CategoryPath>();
  for (const path of values.map(categoryPath))
    if (path.length) paths.set(path.map(categoryKey).join(' > '), path);
  const names = new Set([...paths.values()].flat().map(categoryKey));
  if (names.size > limits.product_category_max)
    throw new RowError(`The product lists more than ${limits.product_category_max} categories`);
  return [...paths.values()];
}

export function validValues(values: Record<string, unknown>): CatalogValues {
  const present = Object.fromEntries(
    Object.entries(values).filter(([, value]) => value !== '' && value !== undefined),
  );
  const parsed = catalogValuesSchema.safeParse(present);
  if (!parsed.success)
    throw new RowError(
      parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; '),
    );
  const url = parsed.data.canonical_url;
  return url ? { ...parsed.data, canonical_url: canonicalUrl(url) ?? url } : parsed.data;
}

const tooLong = ({ title, sku, gtin, url }: CatalogVariant) =>
  [title, sku, gtin, url].some((value) => value.length > limits.variant_text_max_chars);

export function rowItem(
  rowNumber: number,
  build: () => Omit<Extract<CatalogItem, { kind: 'item' }>, 'kind' | 'row_number'>,
): CatalogItem {
  try {
    const item = build();
    if (item.variants.some(tooLong))
      throw new RowError(
        `A variant has a title, SKU, GTIN or link of more than ${limits.variant_text_max_chars} characters`,
      );
    return { kind: 'item', row_number: rowNumber, ...item };
  } catch (error) {
    if (!(error instanceof RowError || error instanceof MarkupLimitError)) throw error;
    return { kind: 'rejected', row_number: rowNumber, detail: error.message.slice(0, 500) };
  }
}

export const refuseRows = (): never =>
  refuse(`The file has more than ${policy.commerce.import_max_rows} products`, 'catalog_too_large');

export const refuseEmpty = (): never => refuse('No products were found to import', 'catalog_empty');

export function boundedRows<T>(rows: T[]): T[] {
  if (!rows.length) refuseEmpty();
  if (rows.length > policy.commerce.import_max_rows) refuseRows();
  return rows;
}

export function priceSpan(prices: readonly number[]) {
  if (!prices.length) return { price: undefined, price_max: undefined };
  const low = prices.reduce((a, b) => Math.min(a, b));
  const high = prices.reduce((a, b) => Math.max(a, b));
  return { price: low, price_max: high === low ? undefined : high };
}
