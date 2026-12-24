import { useState } from 'react';

import type {
  CommerceProductListRow,
  CommerceProductRow,
} from '@citeladder/contracts/commerce-suite';

import { formatAmount, formatCount, formatMean, formatPercent } from '@/lib/format';

export const PRODUCT_COLUMNS = [
  {
    key: 'visibility',
    label: 'Visibility',
    hint: 'Share of prompt runs in the window that named the product.',
  },
  { key: 'appearances', label: 'Appearances', hint: 'Prompt runs that named the product.' },
  {
    key: 'win_rate',
    label: 'Win rate',
    hint: 'Of the ranked prompt runs that named it, the share that ranked it first.',
  },
  {
    key: 'position',
    label: 'Position',
    hint: 'Its mean rank in the prompt runs that ranked it; a carousel rank counts first.',
  },
  {
    key: 'competing_brands',
    label: 'Competing brands',
    hint: 'Other brands named in its prompt runs, with the share of those runs each appeared in.',
  },
  {
    key: 'competing_products',
    label: 'Competing products',
    hint: 'Products named in its prompt runs, most often first.',
  },
  {
    key: 'fan_out',
    label: 'Top fan-out query',
    hint: 'The search the engines ran most often in the prompt runs that named it.',
  },
  { key: 'gtin', label: 'GTIN', hint: 'Whether the catalog lists a GTIN for it or a variant.' },
  { key: 'catalog_brand', label: 'Catalog brand', hint: 'Whether the catalog names its brand.' },
  {
    key: 'description_chars',
    label: 'Description length',
    hint: 'Characters in the catalog description.',
  },
  {
    key: 'category_depth',
    label: 'Category depth',
    hint: 'Levels in its deepest catalog category path.',
  },
  { key: 'image_count', label: 'Images', hint: 'Images its catalog source lists.' },
  {
    key: 'mentioned_price',
    label: 'Mentioned price',
    hint: 'Median price the prompt runs quoted; other currencies are counted, not converted.',
  },
  {
    key: 'rating',
    label: 'Rating',
    hint: 'Median rating out of 5 the prompt runs quoted, with the most reviews any of them quoted.',
  },
  { key: 'catalog_price', label: 'Catalog price', hint: 'The price in your catalog.' },
  {
    key: 'catalog_rating',
    label: 'Page rating',
    hint: 'The rating out of 5 and review count its own product page states.',
  },
  { key: 'merchants', label: 'Merchants', hint: 'Where the prompt runs send shoppers to buy it.' },
  {
    key: 'ai_revenue',
    label: 'Purchase revenue',
    hint: 'Revenue GA4 recorded for its SKUs from AI referral sessions in the window.',
  },
  {
    key: 'merchant_issues',
    label: 'Issues',
    hint: 'Merchant Center item issues in the latest sync.',
  },
] as const;

export type ProductColumnKey = (typeof PRODUCT_COLUMNS)[number]['key'];

export type ProductCell =
  | Readonly<{ kind: 'value'; text: string; note?: string }>
  | Readonly<{ kind: 'missing'; state: MissingState; note?: string }>;

export type ListCell =
  | ProductCell
  | Readonly<{ kind: 'marks'; marks: readonly ProductMark[]; more: number; text: string }>;

type ProductMark = Readonly<{ name: string; label: string; websiteUrl: string | null }>;

type MissingState = 'unavailable' | 'unknown' | 'none' | 'not_applicable';

const missing = (state: MissingState, note?: string): ProductCell => ({
  kind: 'missing',
  state,
  ...(note ? { note } : {}),
});

const figureCell = (value: number | null, format: (value: number) => string): ProductCell =>
  value === null ? missing('unavailable') : { kind: 'value', text: format(value) };

function mentionedPrice(row: CommerceProductRow): ProductCell {
  const { median, currency, quoted, other_currency } = row.mentioned_price;
  const note = other_currency
    ? `+${formatCount(other_currency)} in other or unknown currencies`
    : undefined;
  if (median === null || quoted === 0)
    return missing(row.appearances && !other_currency ? 'none' : 'unavailable', note);
  return { kind: 'value', text: formatAmount(median, currency), ...(note ? { note } : {}) };
}

export function ratingText({ median, reviews }: CommerceProductRow['rating']): string {
  if (median === null) return '';
  if (reviews === null) return formatMean(median);
  return `${formatMean(median)} (${formatCount(reviews)} ${reviews === 1 ? 'review' : 'reviews'})`;
}

function ratingCell(rating: CommerceProductRow['rating']): ProductCell {
  return rating.median === null
    ? missing('unavailable')
    : { kind: 'value', text: ratingText(rating) };
}

function catalogPrice(row: CommerceProductRow): ProductCell {
  const price = row.catalog_price;
  if (price === null) return missing(row.kind === 'owned' ? 'unknown' : 'not_applicable');
  const min = formatAmount(price.min, price.currency);
  if (price.min === price.max) return { kind: 'value', text: min };
  return { kind: 'value', text: `${min}–${formatAmount(price.max, price.currency)}` };
}

function catalogRating(row: CommerceProductRow): ProductCell {
  if (row.kind !== 'owned') return missing('not_applicable');
  if (!row.catalog_rating) return missing('unknown');
  const { value, reviews } = row.catalog_rating;
  return { kind: 'value', text: ratingText({ median: value, reviews }) };
}

type FeedKey = keyof NonNullable<CommerceProductRow['feed']>;

function feedCell(row: CommerceProductRow, key: FeedKey): ProductCell {
  if (row.feed === null) return missing('not_applicable');
  const value = row.feed[key];
  if (value === null) return missing('unknown');
  if (typeof value === 'boolean') return { kind: 'value', text: value ? 'Yes' : 'No' };
  return { kind: 'value', text: formatCount(value) };
}

function aiRevenue(row: CommerceProductRow, currency: string | null): ProductCell {
  if (row.kind !== 'owned') return missing('not_applicable');
  if (row.ai_revenue === null || currency === null) return missing('unavailable');
  return { kind: 'value', text: formatAmount(row.ai_revenue, currency) };
}

export const LIST_SEPARATOR = ' · ';

function merchantList(row: CommerceProductRow): ProductCell {
  if (!row.merchants.length) return missing('none');
  const text = row.merchants
    .map((merchant) => `${merchant.name} (${formatCount(merchant.count)})`)
    .join(LIST_SEPARATOR);
  return { kind: 'value', text };
}

function markCell(marks: readonly ProductMark[], total: number): ListCell {
  if (!marks.length) return missing('none');
  const more = total - marks.length;
  const labels = marks.map((mark) => mark.label).join(', ');
  return {
    kind: 'marks',
    marks,
    more,
    text: more ? `${labels} +${formatCount(more)} more` : labels,
  };
}

function competingBrands({ competing }: CommerceProductListRow): ListCell {
  const marks = competing.brands.map((entry) => ({
    name: entry.brand,
    label: `${entry.brand} ${formatPercent(entry.share)}`,
    websiteUrl: entry.website_url,
  }));
  return markCell(marks, competing.brand_count);
}

function competingProducts({ competing }: CommerceProductListRow): ListCell {
  const marks = competing.products.map((entry) => ({
    name: entry.brand || entry.name,
    label: entry.name,
    websiteUrl: entry.website_url,
  }));
  return markCell(marks, competing.product_count);
}

function fanOut({ fan_out }: CommerceProductListRow): ProductCell {
  if (fan_out.top === null) return missing(fan_out.reported ? 'none' : 'unavailable');
  const more = fan_out.total - 1;
  return { kind: 'value', text: fan_out.top, ...(more ? { note: `+${formatCount(more)}` } : {}) };
}

function merchantIssues(row: CommerceProductRow): ProductCell {
  if (row.merchant_issues === null)
    return missing(row.kind === 'owned' ? 'unavailable' : 'not_applicable');
  return { kind: 'value', text: formatCount(row.merchant_issues) };
}

const FEED_FIELDS = {
  gtin: 'gtin',
  catalog_brand: 'brand',
  description_chars: 'description_chars',
  category_depth: 'category_depth',
  image_count: 'image_count',
} as const satisfies Partial<Record<ProductColumnKey, FeedKey>>;
type FeedColumn = keyof typeof FEED_FIELDS;
const isFeedColumn = (key: ProductRowColumn): key is FeedColumn => key in FEED_FIELDS;

type ContextColumn = 'competing_brands' | 'competing_products' | 'fan_out';
export type ProductRowColumn = Exclude<ProductColumnKey, ContextColumn>;

export function listCell(
  row: CommerceProductListRow,
  key: ProductColumnKey,
  revenueCurrency: string | null,
): ListCell {
  const context = key === 'competing_brands' || key === 'competing_products' || key === 'fan_out';
  if (context && row.appearances === 0) return missing('unavailable');
  switch (key) {
    case 'competing_brands':
      return competingBrands(row);
    case 'competing_products':
      return competingProducts(row);
    case 'fan_out':
      return fanOut(row);
    default:
      return productCell(row, key, revenueCurrency);
  }
}

export function productCell(
  row: CommerceProductRow,
  key: ProductRowColumn,
  revenueCurrency: string | null,
): ProductCell {
  if (isFeedColumn(key)) return feedCell(row, FEED_FIELDS[key]);
  if (key === 'catalog_price') return catalogPrice(row);
  if (key === 'catalog_rating') return catalogRating(row);
  return metricCell(row, key, revenueCurrency);
}

function metricCell(
  row: CommerceProductRow,
  key: Exclude<ProductRowColumn, FeedColumn | 'catalog_price' | 'catalog_rating'>,
  revenueCurrency: string | null,
): ProductCell {
  switch (key) {
    case 'visibility':
      return figureCell(row.visibility, formatPercent);
    case 'appearances':
      return { kind: 'value', text: formatCount(row.appearances) };
    case 'win_rate':
      return figureCell(row.win_rate, formatPercent);
    case 'position':
      return figureCell(row.position, formatMean);
    case 'mentioned_price':
      return mentionedPrice(row);
    case 'rating':
      return ratingCell(row.rating);
    case 'merchants':
      return merchantList(row);
    case 'ai_revenue':
      return aiRevenue(row, revenueCurrency);
    case 'merchant_issues':
      return merchantIssues(row);
    default: {
      const exhaustive: never = key;
      return exhaustive;
    }
  }
}

const HOLDER_LABELS = {
  owned: 'Your product',
  approved_competitor: 'Competitor',
  ai_observed_competitor: 'Seen in prompts',
} as const satisfies Record<CommerceProductRow['kind'], string>;

const holderLabel = (kind: CommerceProductRow['kind']) => HOLDER_LABELS[kind];

export const holderCaption = (holder: Pick<CommerceProductRow, 'brand' | 'kind'>) =>
  [holder.brand, holderLabel(holder.kind)].filter(Boolean).join(' · ');

function csvText(cell: ListCell): string {
  if (cell.kind === 'marks') return cell.text;
  const text = cell.kind === 'value' ? cell.text : '';
  if (!cell.note) return text;
  return text ? `${text} (${cell.note})` : `(${cell.note})`;
}

export function productCsv(
  rows: readonly CommerceProductListRow[],
  columns: readonly ProductColumnKey[],
  revenueCurrency: string | null,
): { headers: string[]; rows: string[][] } {
  const shown = PRODUCT_COLUMNS.filter((column) => columns.includes(column.key));
  return {
    headers: ['Product', 'Brand', 'Holder', 'URL', ...shown.map((column) => column.label)],
    rows: rows.map((row) => [
      row.name,
      row.brand,
      holderLabel(row.kind),
      row.url,
      ...shown.map((column) => csvText(listCell(row, column.key, revenueCurrency))),
    ]),
  };
}

const STORAGE_KEY = 'citeladder:commerce:product-columns:v2';
const DEFAULT_KEYS: readonly ProductColumnKey[] = [
  'visibility',
  'win_rate',
  'position',
  'appearances',
  'competing_brands',
  'competing_products',
  'fan_out',
];
const ALL_KEYS = PRODUCT_COLUMNS.map((column) => column.key);
const KNOWN_KEYS: ReadonlySet<unknown> = new Set(ALL_KEYS);
const isColumnKey = (value: unknown): value is ProductColumnKey => KNOWN_KEYS.has(value);

function storedColumns(): ProductColumnKey[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? 'null');
    if (Array.isArray(parsed)) return ALL_KEYS.filter((key) => parsed.includes(key));
  } catch {}
  return [...DEFAULT_KEYS];
}

export function useProductColumns() {
  const [shown, setShown] = useState<ProductColumnKey[]>(storedColumns);
  const toggle = (key: ProductColumnKey) => {
    const next = shown.includes(key)
      ? shown.filter((value) => value !== key)
      : ALL_KEYS.filter((value) => value === key || shown.includes(value));
    setShown(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next.filter(isColumnKey)));
    } catch {}
  };
  return { shown, toggle };
}
