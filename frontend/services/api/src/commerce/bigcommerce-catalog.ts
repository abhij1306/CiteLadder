import { z } from 'zod';

import { policy } from '../config.ts';
import { fragmentText } from '../web-evidence/html.ts';
import {
  boundedRows,
  pathsOf,
  imageCount,
  priceSpan,
  refuse,
  refuseRows,
  rowItem,
  RowError,
  validValues,
  type CatalogItem,
  type CatalogVariant,
} from './catalog-rows.ts';

const limits = policy.commerce.catalog_sources;
const money = z.number().nonnegative().nullish();
const code = z.string().nullish();

const variantSchema = z.object({
  sku: code,
  upc: code,
  gtin: code,
  price: money,
  calculated_price: money,
  option_values: z.array(z.object({ label: z.string() })).nullish(),
});
const imageSchema = z.object({
  url_standard: z.string().nullish(),
  url_zoom: z.string().nullish(),
  is_thumbnail: z.boolean().nullish(),
  sort_order: z.number().nullish(),
});
const productSchema = z.object({
  name: z.string(),
  sku: code,
  upc: code,
  gtin: code,
  mpn: code,
  description: z.string().nullish(),
  brand_id: z.number().int().nullish(),
  categories: z.array(z.number().int()).nullish(),
  price: money,
  calculated_price: money,
  custom_url: z.object({ url: z.string() }).nullish(),
  images: z.array(imageSchema).nullish(),
  variants: z.array(variantSchema).nullish(),
});
const namedSchema = z.object({ id: z.number().int(), name: z.string() });
const categorySchema = namedSchema.extend({ parent_id: z.number().int().nullish() });
const payloadSchema = z.object({
  store: z.object({ url: z.string(), currency: z.string() }),
  categories: z.array(categorySchema),
  brands: z.array(namedSchema),
  products: z.array(z.unknown()),
});

type Category = z.infer<typeof categorySchema>;
type Product = z.infer<typeof productSchema>;

function categoryPath(categories: readonly Category[]) {
  const byId = new Map(categories.map((category) => [category.id, category]));
  return (id: number): string => {
    const names: string[] = [];
    const seen = new Set<number>();
    for (
      let cursor = byId.get(id);
      cursor && !seen.has(cursor.id);
      cursor = cursor.parent_id ? byId.get(cursor.parent_id) : undefined
    ) {
      seen.add(cursor.id);
      names.unshift(cursor.name.replaceAll('>', ' '));
    }
    return names.slice(0, limits.category_depth_max).join(' > ');
  };
}

const priceOf = (item: { calculated_price?: number | null; price?: number | null }) =>
  item.calculated_price ?? item.price ?? null;

function productUrl(store: string, product: Product): string | undefined {
  if (!store || !product.custom_url) return undefined;
  try {
    return new URL(product.custom_url.url, store).toString();
  } catch {
    return undefined;
  }
}

function leadImage(product: Product): string | undefined {
  const [first] = (product.images ?? []).toSorted(
    (a, b) =>
      Number(Boolean(b.is_thumbnail)) - Number(Boolean(a.is_thumbnail)) ||
      (a.sort_order ?? 0) - (b.sort_order ?? 0),
  );
  return first?.url_zoom || first?.url_standard || undefined;
}

function priceValues(product: Product, variants: readonly CatalogVariant[]) {
  const prices = variants.flatMap((variant) => (variant.price === null ? [] : [variant.price]));
  if (prices.length) return priceSpan(prices);
  return { price: priceOf(product) ?? undefined };
}

const storeImageCount = (product: Product) =>
  product.images
    ? imageCount(product.images.map((image) => image.url_zoom || image.url_standard || ''))
    : undefined;

function identifiers(product: Product, variants: readonly CatalogVariant[]) {
  const only = variants.length === 1 ? variants[0] : undefined;
  return {
    sku: product.sku || only?.sku || '',
    gtin: product.gtin || product.upc || only?.gtin || '',
    mpn: product.mpn ?? '',
  };
}

function variantsOf(product: Product): CatalogVariant[] {
  return (product.variants ?? []).map((variant) => ({
    title:
      (variant.option_values ?? []).map((option) => option.label).join(' / ') ||
      (variant.sku ?? ''),
    sku: variant.sku ?? '',
    gtin: variant.gtin || variant.upc || '',
    price: priceOf(variant),
    url: '',
  }));
}

function readPayload(content: string): z.infer<typeof payloadSchema> {
  try {
    return payloadSchema.parse(JSON.parse(content));
  } catch {
    return refuse('The store returned an unreadable catalog');
  }
}

export type StoreNames = Omit<z.infer<typeof payloadSchema>, 'products'>;

export function bigCommerceNames(content: string): StoreNames {
  const { store, categories, brands } = readPayload(content);
  return { store, categories, brands };
}

const listedIds = (rows: string, field: RegExp) =>
  new Set([...rows.matchAll(field)].flatMap(([, ids = '']) => ids.split(',').map(Number)));

export function bigCommerceHead({ store, ...names }: StoreNames) {
  const categories = new Map(names.categories.map((category) => [category.id, category]));
  const brands = new Map(names.brands.map((brand) => [brand.id, brand]));
  return (rows: string): string => {
    const used = listedIds(rows, /"categories":\[([\d,]+)\]/gu);
    for (const id of used) {
      const parent = categories.get(id)?.parent_id;
      if (parent) used.add(parent);
    }
    const head = JSON.stringify({
      store,
      categories: [...used].flatMap((id) => categories.get(id) ?? []),
      brands: [...listedIds(rows, /"brand_id":(\d+)/gu)].flatMap((id) => brands.get(id) ?? []),
    });
    return `${head.slice(0, -1)},"products":[`;
  };
}

export function parseBigCommercePayload({
  content,
  rowsBefore,
}: Readonly<{ content: string; rowsBefore: number | undefined }>): CatalogItem[] {
  const payload = readPayload(content);
  const { store } = payload;
  const brands = new Map(payload.brands.map((brand) => [brand.id, brand.name]));
  const path = categoryPath(payload.categories);
  const currency = /^[A-Za-z]{3}$/u.test(store.currency) ? store.currency.toUpperCase() : '';
  const before = rowsBefore ?? 0;
  if (before + payload.products.length > policy.commerce.import_max_rows) refuseRows();
  const products = rowsBefore === undefined ? boundedRows(payload.products) : payload.products;
  return products.map((raw, index) =>
    rowItem(before + index + 1, () => {
      const parsed = productSchema.safeParse(raw);
      if (!parsed.success) throw new RowError('Not a BigCommerce product');
      const product = parsed.data;
      const variants = variantsOf(product);
      return {
        values: validValues({
          name: product.name,
          brand: brands.get(product.brand_id ?? -1) ?? '',
          description: fragmentText(product.description ?? ''),
          ...priceValues(product, variants),
          currency,
          canonical_url: productUrl(store.url, product),
          image_url: leadImage(product),
          image_count: storeImageCount(product),
          ...identifiers(product, variants),
        }),
        variants: variants.length > 1 ? variants.slice(0, limits.variant_limit) : [],
        paths: pathsOf((product.categories ?? []).map(path)),
      };
    }),
  );
}
