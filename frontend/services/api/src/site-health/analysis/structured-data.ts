import {
  attribute,
  childElements,
  elements,
  hasAttribute,
  type HtmlElement,
  type HtmlNode,
} from '../../web-evidence/html.ts';
import { onlyOf } from '../../lists.ts';
import { compareText, stripTrailing } from '../../text-order.ts';
import {
  bounded,
  firstString,
  isEmpty,
  isObject,
  pathValue,
  relationshipUrl,
  type JsonObject,
} from './json-ld-values.ts';
import { lenientJson } from './lenient-json.ts';
import { perElement, plainText, squashedText } from './document-index.ts';
import { analysisPolicy, limits } from './policy.ts';
import {
  imageUrls,
  PRODUCT_KEYS,
  productEnrichment,
  referenceResolver,
  unresolved,
  withVariantOffers,
  type ProductValues,
  type Resolve,
  type SchemaProduct,
} from './product-schema.ts';

const sd = analysisPolicy.structured_data;
const RECOGNIZED = new Set(sd.recognized_types);
const REQUIRED: Record<string, string[]> = sd.required_properties;
export type SchemaBlock = {
  type: string;
  syntax: 'json-ld' | 'microdata';
  entity_index?: number;
  parent_property?: string;
  required: string[];
  present: string[];
  missing: string[];
  valid: boolean;
  schema_id: string;
  name: string;
  author: string;
  date_published: string;
  date_modified: string;
  same_as: string[];
  props_present: string[];
  description?: string;
  url: string;
  category?: string;
  is_part_of_url?: string;
  main_entity_id: string;
  main_entity_of_page_id: string;
  breadcrumb_items?: string[];
  product: SchemaProduct;
};
const emptyProductValues = (): ProductValues => {
  const values: Partial<ProductValues> = {};
  for (const key of PRODUCT_KEYS) values[key] = [];
  return values as ProductValues;
};

function cleanType(value: unknown): string {
  if (typeof value !== 'string') return '';
  let token = stripTrailing(value.trim(), '/');
  if (token.includes('/')) token = token.slice(token.lastIndexOf('/') + 1);
  if (token.includes('#')) token = token.slice(token.lastIndexOf('#') + 1);
  return token;
}
const cleanTypes = (value: unknown) => [
  ...new Set((Array.isArray(value) ? value : [value]).map(cleanType).filter(Boolean)),
];

type NestedJsonLd = { object: JsonObject; parentProperty: string };

function* jsonObjects(node: unknown, depth = 0, parentProperty = ''): Generator<NestedJsonLd> {
  if (depth > limits.jsonld_depth) return;
  if (Array.isArray(node)) {
    for (const child of node) yield* nestedObjects(child, depth, parentProperty);
    return;
  }
  if (!isObject(node)) return;
  yield { object: node, parentProperty };
  for (const [key, child] of Object.entries(node))
    yield* nestedObjects(child, depth, key === '@graph' ? '' : key);
}

function* nestedObjects(
  child: unknown,
  depth: number,
  parentProperty: string,
): Generator<NestedJsonLd> {
  if (typeof child === 'object' && child !== null)
    yield* jsonObjects(child, depth + 1, parentProperty);
}

function breadcrumbItems(value: unknown) {
  const urls: string[] = [];
  for (const entry of Array.isArray(value) ? value : [value]) {
    if (!isObject(entry)) continue;
    const url = relationshipUrl(entry.item || entry);
    if (url && !urls.includes(url)) urls.push(bounded(url, limits.same_as_chars));
    if (urls.length >= limits.same_as_entries) break;
  }
  return urls;
}

const blockImages = new WeakMap<SchemaBlock, string[]>();
const PRODUCT_SUBTYPES = new Set(sd.product_subtypes);
const blockType = (type: string) => (PRODUCT_SUBTYPES.has(type) ? 'Product' : type);

function enrichment(object: JsonObject, type: string, resolve: Resolve) {
  const sameAs = typeof object.sameAs === 'string' ? [object.sameAs] : object.sameAs;
  return {
    schema_id: bounded(relationshipUrl(object['@id']), limits.same_as_chars),
    name: bounded(firstString(object.name) || firstString(object.headline), limits.name_chars),
    author: bounded(firstString(object.author), limits.author_chars),
    date_published: bounded(firstString(object.datePublished), limits.date_chars),
    date_modified: bounded(firstString(object.dateModified), limits.date_chars),
    same_as: Array.isArray(sameAs)
      ? sameAs
          .slice(0, limits.same_as_entries)
          .filter((entry): entry is string => typeof entry === 'string' && Boolean(entry.trim()))
          .map((entry) => bounded(entry.trim(), limits.same_as_chars))
      : [],
    props_present: sd.property_paths.filter((path) => !isEmpty(pathValue(object, path))),
    description: bounded(firstString(object.description), limits.name_chars),
    url: bounded(relationshipUrl(object.url), limits.same_as_chars),
    category: bounded(firstString(object.category), limits.name_chars),
    is_part_of_url: bounded(relationshipUrl(object.isPartOf), limits.same_as_chars),
    main_entity_id: bounded(relationshipUrl(object.mainEntity), limits.same_as_chars),
    main_entity_of_page_id: bounded(relationshipUrl(object.mainEntityOfPage), limits.same_as_chars),
    breadcrumb_items: type === 'BreadcrumbList' ? breadcrumbItems(object.itemListElement) : [],
    product: productEnrichment(object, resolve),
  };
}

function objectBlocks(
  { object: declared, parentProperty }: NestedJsonLd,
  origin: { syntax: 'json-ld'; entityIndex: number } | { syntax: 'microdata' },
  resolve: Resolve,
): SchemaBlock[] {
  const declaredTypes = cleanTypes(declared['@type']);
  const object = declaredTypes.includes('ProductGroup')
    ? withVariantOffers(declared, resolve)
    : declared;
  return [...new Set(declaredTypes.map(blockType))]
    .filter((type) => RECOGNIZED.has(type))
    .map((type) => {
      const required = REQUIRED[type] ?? [];
      const present = required.filter((name) => name in object && !isEmpty(object[name]));
      const missing = required.filter((name) => !present.includes(name));
      const block: SchemaBlock = {
        type,
        syntax: origin.syntax,
        ...(origin.syntax === 'json-ld' ? { entity_index: origin.entityIndex } : {}),
        parent_property: bounded(parentProperty, limits.name_chars),
        required,
        present,
        missing,
        valid: !missing.length,
        ...enrichment(object, type, resolve),
      };
      const images = imageUrls(resolve(object.image));
      if (images) blockImages.set(block, images);
      return block;
    });
}

function declaredSchemaTypes(objects: NestedJsonLd[], root: HtmlNode, maxTypes: number) {
  const types = new Set(objects.flatMap(({ object }) => cleanTypes(object['@type'])));
  for (const node of elements(root))
    if (hasAttribute(node, 'itemscope'))
      for (const candidate of attribute(node, 'itemtype').split(/\s+/u)) {
        const type = cleanType(candidate);
        if (type) types.add(type);
      }
  return [...types]
    .sort(compareText)
    .slice(0, maxTypes)
    .map((type) => bounded(type, limits.name_chars));
}

function jsonLdObjects(raw: string[]) {
  const objects: NestedJsonLd[] = [];
  let invalid = 0;
  for (const body of raw) {
    if (!body.trim()) continue;
    const parsed = lenientJson(body.trim());
    if (parsed.ok) for (const object of jsonObjects(parsed.value)) objects.push(object);
    else invalid++;
  }
  return { objects, invalid };
}

function jsonLdBlocks(objects: NestedJsonLd[], maxBlocks: number): SchemaBlock[] {
  const resolve = referenceResolver(objects.map(({ object }) => object));
  const blocks: SchemaBlock[] = [];
  for (const [entityIndex, object] of objects.entries()) {
    blocks.push(...objectBlocks(object, { syntax: 'json-ld', entityIndex }, resolve));
    if (blocks.length >= maxBlocks) return blocks.slice(0, maxBlocks);
  }
  return blocks;
}

const URL_VALUE_ATTRIBUTES: Record<string, string> = {
  a: 'href',
  area: 'href',
  link: 'href',
  audio: 'src',
  embed: 'src',
  iframe: 'src',
  img: 'src',
  source: 'src',
  track: 'src',
  video: 'src',
  object: 'data',
};

function absoluteUrl(value: string, baseUrl: string) {
  if (!value) return value;
  try {
    return new URL(value, baseUrl).href;
  } catch {
    return value;
  }
}

function microdataValue(node: HtmlElement, baseUrl: string) {
  const content = attribute(node, 'content').trim();
  if (content) return content;
  if (node.tagName === 'meta') return '';
  const urlAttribute = URL_VALUE_ATTRIBUTES[node.tagName];
  if (urlAttribute) return absoluteUrl(attribute(node, urlAttribute).trim(), baseUrl);
  if (node.tagName === 'data' || node.tagName === 'meter') return attribute(node, 'value').trim();
  if (node.tagName === 'time' && hasAttribute(node, 'datetime'))
    return attribute(node, 'datetime').trim();
  return squashedText(node);
}

function* itemProperties(item: HtmlElement): Generator<HtmlElement> {
  const pending = childElements(item).toReversed();
  while (pending.length) {
    const node = pending.pop()!;
    if (hasAttribute(node, 'itemprop')) yield node;
    if (hasAttribute(node, 'itemscope')) continue;
    for (const child of childElements(node).toReversed()) pending.push(child);
  }
}

const propertyNames = (node: HtmlElement) =>
  attribute(node, 'itemprop').split(/\s+/u).map(cleanType).filter(Boolean);

type MicrodataUrls = { baseUrl: string; valueOf: (property: HtmlElement) => string };

function propertyValue(property: HtmlElement, depth: number, urls: MicrodataUrls): unknown {
  if (!hasAttribute(property, 'itemscope')) return urls.valueOf(property);
  return depth < limits.jsonld_depth ? microdataObject(property, urls, depth + 1) : undefined;
}

function microdataObject(item: HtmlElement, urls: MicrodataUrls, depth = 0): JsonObject {
  const properties = new Map<string, unknown[]>([
    ['@type', attribute(item, 'itemtype').split(/\s+/u).filter(Boolean)],
  ]);
  const id = absoluteUrl(attribute(item, 'itemid').trim(), urls.baseUrl);
  if (id) properties.set('@id', [id]);
  for (const property of itemProperties(item)) {
    const value = propertyValue(property, depth, urls);
    if (isEmpty(value)) continue;
    for (const name of propertyNames(property).filter((name) => !name.startsWith('@'))) {
      const list = properties.get(name);
      if (list) list.push(value);
      else properties.set(name, [value]);
    }
  }
  return Object.fromEntries(
    [...properties].map(([name, list]) => [name, list.length === 1 ? list[0] : list]),
  );
}

function microdataBlocks(root: HtmlNode, maxBlocks: number, baseUrl: string): SchemaBlock[] {
  const blocks: SchemaBlock[] = [];
  const urls = { baseUrl, valueOf: perElement((node) => microdataValue(node, baseUrl)) };
  for (const node of elements(root)) {
    if (!hasAttribute(node, 'itemscope') || !attribute(node, 'itemtype').trim()) continue;
    const nested = {
      object: microdataObject(node, urls),
      parentProperty: propertyNames(node)[0] ?? '',
    };
    blocks.push(...objectBlocks(nested, { syntax: 'microdata' }, unresolved));
    if (blocks.length >= maxBlocks) return blocks.slice(0, maxBlocks);
  }
  return blocks;
}

function productImages(blocks: readonly SchemaBlock[]) {
  const distinct = new Set(blocks.flatMap((block) => blockImages.get(block) ?? []));
  const reported = blocks.some((block) => blockImages.has(block));
  return {
    images: [...distinct]
      .filter((url) => url.length <= limits.url_chars)
      .slice(0, sd.product_max_values),
    image_count: reported ? distinct.size : null,
  };
}

const blockName = (block: SchemaBlock) => block.name.trim().toLowerCase();

function sameProductRating(all: SchemaBlock[], chosen: SchemaBlock[], known: string[]) {
  const own = onlyOf(
    new Set(chosen.filter((block) => block.parent_property !== 'hasVariant').map(blockName)),
  );
  const rated = all.flatMap((block) =>
    own && blockName(block) === own && block.product.rating?.length
      ? [{ rating: block.product.rating, review_count: block.product.review_count ?? [] }]
      : [],
  );
  const fitting = known.length
    ? rated.filter((entry) => entry.review_count.length && known.includes(entry.rating[0] ?? ''))
    : rated;
  const [first] = fitting;
  return new Set(fitting.map((entry) => JSON.stringify(entry))).size === 1 ? first : undefined;
}

function productFacts(blocks: SchemaBlock[]) {
  const all = blocks.filter((block) => block.type === 'Product');
  const preferred = all.filter(
    (block) =>
      (['sku', 'gtin', 'mpn', 'brand', 'price'] as const).some(
        (key) => block.product[key]?.length,
      ) || block.props_present.includes('offers'),
  );
  const chosen = preferred.length ? preferred : all;
  const merged = emptyProductValues();
  let shipping = false;
  let returns = false;
  for (const block of chosen) {
    const product: SchemaProduct = {
      name: [block.name],
      description: [block.description ?? ''],
      url: [block.url],
      category: [block.category ?? ''],
      ...block.product,
    };
    for (const key of PRODUCT_KEYS)
      for (const value of product[key] ?? [])
        if (value && !merged[key].includes(value) && merged[key].length < sd.product_max_values)
          merged[key].push(value.slice(0, sd.product_max_value_chars));
    shipping ||= Boolean(product.shipping);
    returns ||= Boolean(product.returns);
  }
  if (!merged.review_count.length)
    Object.assign(merged, sameProductRating(all, chosen, merged.rating));
  return {
    schema_product_count: chosen.length,
    ...merged,
    shipping,
    returns,
    ...productImages(chosen),
  };
}

export function structuredDataFacts(root: HtmlNode, maxBlocks: number, baseUrl: string) {
  const raw = [...elements(root, 'script')]
    .filter((node) => attribute(node, 'type').toLowerCase() === 'application/ld+json')
    .map(plainText);
  const { objects, invalid } = jsonLdObjects(raw);
  const jsonLd = jsonLdBlocks(objects, maxBlocks);
  const microdata = microdataBlocks(root, maxBlocks, baseUrl);
  const blocks = [...jsonLd, ...microdata].slice(0, maxBlocks);
  return {
    blocks,
    count: blocks.length,
    has_json_ld: jsonLd.length > 0,
    has_microdata: microdata.length > 0,
    invalid_json_ld_count: invalid,
    types: [...new Set(blocks.map((block) => block.type))].sort(compareText),
    declared_types: declaredSchemaTypes(objects, root, maxBlocks),
    product: productFacts(blocks),
  };
}
