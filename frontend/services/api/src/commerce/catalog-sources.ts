import { CATALOG_TEMPLATE_REQUIRED } from '@citeladder/contracts/commerce-requests';
import type {
  CatalogCategoryProposal,
  CatalogImportStage,
} from '@citeladder/contracts/commerce-suite';
import { parse } from 'csv-parse/sync';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { z } from 'zod';

import { policy } from '../config.ts';
import { record } from '../db/json.ts';
import { groupBy, type NonEmpty } from '../lists.ts';
import { fragmentText } from '../web-evidence/html.ts';
import { parseBigCommercePayload } from './bigcommerce-catalog.ts';
import {
  boundedRows,
  parsePrice,
  pathsOf,
  imageCount,
  priceSpan,
  refuse,
  rowItem,
  RowError,
  text,
  validValues,
  type CatalogItem,
  type CatalogVariant,
  type CategoryPath,
} from './catalog-rows.ts';
import { categoryKey } from './projection-facts.ts';

export type CatalogFormat = CatalogImportStage['source_format'];
const limits = policy.commerce.catalog_sources;

function delimitedRecords(content: string): { header: string[]; rows: Record<string, string>[] } {
  const delimiter = (content.split('\n', 1)[0] ?? '').includes('\t') ? '\t' : ',';
  let rows: string[][];
  try {
    rows = parse(content, {
      bom: true,
      delimiter,
      skip_empty_lines: true,
      relax_column_count: true,
      max_record_size: policy.commerce.import_max_bytes,
    });
  } catch {
    refuse(delimiter === '\t' ? 'Invalid tab-separated file' : 'Invalid comma-separated file');
  }
  const header = (rows.shift() ?? []).map((name) =>
    name.trim().toLowerCase().replace(/^g:/u, '').replaceAll(' ', '_'),
  );
  if (new Set(header).size !== header.length) refuse('The header repeats a column');
  return {
    header,
    rows: rows.map((row) =>
      Object.fromEntries(header.map((name, index) => [name, (row[index] ?? '').trim()])),
    ),
  };
}

function parseTemplate(content: string): CatalogItem[] {
  const { header, rows } = delimitedRecords(content);
  const missing = CATALOG_TEMPLATE_REQUIRED.filter((name) => !header.includes(name));
  if (missing.length) refuse(`The CSV template needs these columns: ${missing.join(', ')}`);
  return boundedRows(rows).map((row, index) =>
    rowItem(index + 2, () => {
      for (const name of CATALOG_TEMPLATE_REQUIRED)
        if (!row[name]) throw new RowError(`${name} is required`);
      const price = row.price ? parsePrice(row.price) : null;
      if (price?.currency && row.currency && price.currency !== row.currency.toUpperCase())
        throw new RowError('price and currency name different currencies');
      return {
        values: validValues({
          name: row.title,
          brand: row.brand,
          description: row.description,
          price: price?.amount,
          currency: (row.currency || price?.currency || '').toUpperCase(),
          canonical_url: row.link,
          image_url: row.image_link,
          image_count: row.image_link === undefined ? undefined : imageCount([row.image_link]),
          sku: row.sku,
          gtin: row.gtin,
        }),
        variants: [],
        paths: pathsOf((row.category ?? '').split('|')),
      };
    }),
  );
}

type FeedItem = {
  row_number: number;
  fields: Record<string, string>;
  product_types: string[];
  images: string[] | null;
};

const reportedImages = (...fields: unknown[]) =>
  fields.some((field) => field !== undefined) ? fields.flatMap(listed) : null;

const listed = (value: unknown): string[] =>
  (Array.isArray(value) ? value : [value]).map(text).filter(Boolean);

const xml = new XMLParser({
  ignoreAttributes: true,
  ignoreDeclaration: true,
  ignorePiTags: true,
  removeNSPrefix: true,
  parseTagValue: false,
  htmlEntities: true,
  isArray: (name) =>
    name === 'item' ||
    name === 'entry' ||
    name === 'product_type' ||
    name === 'additional_image_link',
});

const xmlText = (value: unknown): string =>
  Array.isArray(value) ? (value.map(text).find(Boolean) ?? '') : text(value);

function xmlFeed(content: string): FeedItem[] {
  if (XMLValidator.validate(content) !== true) refuse('Invalid XML feed');
  const document = record(xml.parse(content));
  const items = record(record(document.rss).channel).item ?? record(document.feed).entry;
  if (!Array.isArray(items)) refuse('The XML feed has no items');
  return items.map((item, index) => {
    const fields = record(item);
    const types = fields.product_type;
    return {
      row_number: index + 1,
      fields: Object.fromEntries(
        Object.entries(fields).map(([key, value]) => [key, xmlText(value)]),
      ),
      product_types: Array.isArray(types) ? types.map(text) : [],
      images: reportedImages(fields.image_link, fields.additional_image_link),
    };
  });
}

function jsonFeed(content: string): FeedItem[] {
  let document: unknown;
  try {
    document = JSON.parse(content);
  } catch {
    refuse('Invalid JSON feed');
  }
  const list = Array.isArray(document)
    ? document
    : (record(document).products ?? record(document).resources ?? record(document).items);
  if (!Array.isArray(list)) refuse('The JSON feed has no products');
  const snake = (key: string) => key.replaceAll(/[A-Z]/gu, (letter) => `_${letter.toLowerCase()}`);
  return list.map((entry, index) => {
    const fields: Record<string, string> = {};
    let productTypes: string[] = [];
    let images: string[] | null = null;
    for (const [key, value] of Object.entries(record(entry))) {
      const name = snake(key) === 'offer_id' ? 'id' : snake(key);
      if (name.includes('image_link')) images = [...(images ?? []), ...listed(value)];
      if (name === 'product_types' || name === 'product_type')
        productTypes = (Array.isArray(value) ? value : [value]).map(text).filter(Boolean);
      else if (name === 'price' && typeof value === 'object' && value !== null)
        fields.price = `${text(record(value).value)} ${text(record(value).currency)}`.trim();
      else fields[name] = text(value);
    }
    return { row_number: index + 1, fields, product_types: productTypes, images };
  });
}

function delimitedFeed(content: string): FeedItem[] {
  return delimitedRecords(content).rows.map((fields, index) => ({
    row_number: index + 2,
    fields,
    product_types: fields.product_type ? [fields.product_type] : [],
    images: reportedImages(fields.image_link, fields.additional_image_link?.split(',')),
  }));
}

function groupImageCount(group: readonly FeedItem[]) {
  const reported = group.flatMap((item) => (item.images === null ? [] : [item.images]));
  return reported.length ? imageCount(reported.flat()) : undefined;
}

function feedVariant(item: FeedItem) {
  const { fields } = item;
  if (!fields.title) throw new RowError('title is required');
  if (!fields.id && !fields.link) throw new RowError('id or link is required');
  const price = fields.price ? parsePrice(fields.price) : null;
  return {
    item,
    price,
    variant: {
      title: fields.title,
      sku: fields.id ?? '',
      gtin: fields.gtin ?? '',
      price: price?.amount ?? null,
      url: fields.link ?? '',
    } satisfies CatalogVariant,
  };
}

function feedProduct(group: NonEmpty<FeedItem>, grouped: boolean): CatalogItem {
  const [first, ...rest] = group;
  return rowItem(first.row_number, () => {
    const lead = feedVariant(first);
    const variants = [lead, ...rest.map(feedVariant)];
    const currencies = new Set(
      variants.flatMap((v) => (v.price?.currency ? [v.price.currency] : [])),
    );
    if (currencies.size > 1) throw new RowError('Variants are priced in different currencies');
    const fields = lead.item.fields;
    return {
      values: validValues({
        name: fields.title,
        brand: fields.brand,
        description: fields.description,
        ...priceSpan(variants.flatMap((v) => (v.price ? [v.price.amount] : []))),
        currency: [...currencies][0] ?? '',
        canonical_url: fields.link,
        image_url: fields.image_link,
        image_count: groupImageCount(group),
        sku: grouped ? fields.item_group_id : fields.id,
        gtin: grouped ? '' : fields.gtin,
        mpn: grouped ? '' : fields.mpn,
      }),
      variants: grouped ? variants.slice(0, limits.variant_limit).map((v) => v.variant) : [],
      paths: pathsOf(group.flatMap((item) => item.product_types)),
    };
  });
}

function parseMerchantFeed(content: string): CatalogItem[] {
  const start = content.replace(/^\uFEFF/u, '').trimStart();
  let items: FeedItem[];
  if (start.startsWith('<')) items = xmlFeed(start);
  else if (start.startsWith('{') || start.startsWith('[')) items = jsonFeed(start);
  else items = delimitedFeed(content);
  const groups = groupBy(boundedRows(items), (item) =>
    item.fields.item_group_id ? `group:${item.fields.item_group_id}` : `row:${item.row_number}`,
  );
  return [...groups].map(([key, group]) => feedProduct(group, key.startsWith('group:')));
}

const shopifyProduct = z.object({
  title: z.string(),
  handle: z.string(),
  body_html: z.string().nullish(),
  vendor: z.string().nullish(),
  product_type: z.string().nullish(),
  tags: z.union([z.array(z.string()), z.string()]).nullish(),
  images: z.array(z.object({ src: z.string() })).nullish(),
  variants: z
    .array(
      z.object({
        title: z.string().nullish(),
        sku: z.string().nullish(),
        barcode: z.string().nullish(),
        price: z.union([z.string(), z.number()]).nullish(),
      }),
    )
    .nullish(),
});
const shopifyPage = z.object({ products: z.array(z.unknown()) });

const shopifyPayloadSchema = z.object({ store: z.string(), pages: z.array(z.string()) });

const shopifyImageCount = (images: readonly { src: string }[] | null | undefined) =>
  images ? imageCount(images.map((image) => image.src)) : undefined;

function shopifyItem(store: string, rowNumber: number, raw: unknown): CatalogItem {
  return rowItem(rowNumber, () => {
    const parsed = shopifyProduct.safeParse(raw);
    if (!parsed.success) throw new RowError('Not a Shopify product');
    const product = parsed.data;
    const variants = (product.variants ?? []).map((variant) => {
      const price = text(variant.price);
      return {
        title: variant.title ?? '',
        sku: variant.sku ?? '',
        gtin: variant.barcode ?? '',
        price: price ? parsePrice(price).amount : null,
        url: '',
      } satisfies CatalogVariant;
    });
    const only = variants.length === 1 ? variants[0] : undefined;
    const tags = typeof product.tags === 'string' ? product.tags.split(',') : (product.tags ?? []);
    return {
      values: validValues({
        name: product.title,
        brand: product.vendor ?? '',
        description: fragmentText(product.body_html ?? ''),
        ...priceSpan(
          variants.flatMap((variant) => (variant.price === null ? [] : [variant.price])),
        ),
        canonical_url: `https://${store}/products/${encodeURIComponent(product.handle)}`,
        image_url: product.images?.[0]?.src,
        image_count: shopifyImageCount(product.images),
        sku: only?.sku,
        gtin: only?.gtin,
      }),
      variants: variants.length > 1 ? variants.slice(0, limits.variant_limit) : [],
      paths: [
        ...pathsOf([product.product_type ?? '']),
        ...pathsOf(tags.map((tag) => tag.replaceAll('>', ' ')).slice(0, limits.tag_category_limit)),
      ],
    };
  });
}

function parseShopifyPayload(content: string): CatalogItem[] {
  const payload = shopifyPayloadSchema.parse(JSON.parse(content));
  const products = payload.pages.flatMap((page) => shopifyPage.parse(JSON.parse(page)).products);
  return boundedRows(products).map((raw, index) => shopifyItem(payload.store, index + 1, raw));
}

export function catalogItems(format: CatalogFormat, content: string): CatalogItem[] {
  if (!content.trim()) refuse('The file is empty');
  switch (format) {
    case 'csv':
      return parseTemplate(content);
    case 'merchant_center':
      return parseMerchantFeed(content);
    case 'shopify':
      return parseShopifyPayload(content);
    case 'bigcommerce':
      return parseBigCommercePayload(content);
    default: {
      const unknownFormat: never = format;
      return refuse(`Unknown catalog source ${String(unknownFormat)}`);
    }
  }
}

type TreeNode = { key: string; name: string; parent_key: string | null };

export function proposedTree(items: readonly CatalogItem[]): Map<string, TreeNode> {
  const nodes = new Map<string, TreeNode>();
  const ancestors = (key: string | null) => {
    const seen = new Set<string>();
    for (
      let cursor = key;
      cursor && !seen.has(cursor);
      cursor = nodes.get(cursor)?.parent_key ?? null
    )
      seen.add(cursor);
    return seen;
  };
  for (const item of items) {
    if (item.kind !== 'item') continue;
    for (const path of item.paths) {
      let parent: string | null = null;
      for (const name of path) {
        const key = categoryKey(name);
        const node = nodes.get(key) ?? { key, name, parent_key: null };
        nodes.set(key, node);
        if (!node.parent_key && parent && parent !== key && !ancestors(parent).has(key))
          node.parent_key = parent;
        parent = key;
      }
    }
  }
  return nodes;
}

export function keptCategories(paths: readonly CategoryPath[], excluded: ReadonlySet<string>) {
  const names = new Map<string, string>();
  for (const path of paths)
    for (const name of path) {
      const key = categoryKey(name);
      if (excluded.has(key)) break;
      if (!names.has(key)) names.set(key, name);
    }
  return [...names.values()];
}

export function treeProposal(
  items: readonly CatalogItem[],
  existing: ReadonlySet<string>,
): CatalogCategoryProposal[] {
  const nodes = proposedTree(items);
  const counts = new Map<string, number>();
  for (const item of items)
    if (item.kind === 'item')
      for (const name of keptCategories(item.paths, new Set()))
        counts.set(categoryKey(name), (counts.get(categoryKey(name)) ?? 0) + 1);
  const children = new Map<string | null, TreeNode[]>();
  for (const node of nodes.values())
    children.set(node.parent_key, [...(children.get(node.parent_key) ?? []), node]);
  const out: CatalogCategoryProposal[] = [];
  const visit = (parent: string | null, depth: number) => {
    const level = (children.get(parent) ?? []).sort((a, b) => a.name.localeCompare(b.name));
    for (const node of level) {
      out.push({
        ...node,
        depth,
        product_count: counts.get(node.key) ?? 0,
        existing: existing.has(node.key),
      });
      visit(node.key, depth + 1);
    }
  };
  visit(null, 0);
  return out;
}
