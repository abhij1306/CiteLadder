import { scalarText } from '../../text-order.ts';
import {
  firstObject,
  firstString,
  isEmpty,
  isObject,
  relationshipUrl,
  values,
  type JsonObject,
} from './json-ld-values.ts';
import { analysisPolicy } from './policy.ts';

const sd = analysisPolicy.structured_data;

export const PRODUCT_KEYS = [
  'name',
  'sku',
  'gtin',
  'brand',
  'mpn',
  'price',
  'price_currency',
  'price_valid_until',
  'list_price',
  'group_id',
  'availability',
  'variants',
  'ratings',
  'rating',
  'review_count',
  'color',
  'material',
  'gender',
  'condition',
  'product_id',
  'description',
  'url',
  'category',
] as const;
export type ProductValues = Record<(typeof PRODUCT_KEYS)[number], string[]>;
export type SchemaProduct = Partial<ProductValues> & {
  shipping?: boolean;
  returns?: boolean;
};

export type Resolve = (value: unknown) => unknown;
export const unresolved: Resolve = (value) => value;

const isReference = (value: JsonObject) => {
  for (const key in value) if (key !== '@id' && key !== '@type') return false;
  return true;
};
const idOf = (value: JsonObject) => (typeof value['@id'] === 'string' ? value['@id'].trim() : '');

export function referenceResolver(nodes: readonly JsonObject[]): Resolve {
  const defined = new Map<string, JsonObject>();
  for (const node of nodes) {
    const id = idOf(node);
    if (id && !isReference(node) && !defined.has(id)) defined.set(id, node);
  }
  const one = (value: unknown) =>
    isObject(value) && isReference(value) ? (defined.get(idOf(value)) ?? value) : value;
  return (value) => (Array.isArray(value) ? value.map(one) : one(value));
}

function distinctObjects(sources: readonly unknown[], resolve: Resolve): JsonObject[] {
  const found = new Set<JsonObject>();
  let examined = 0;
  for (const source of sources)
    for (const item of Array.isArray(source) ? source : [source]) {
      if (++examined > sd.product_max_offers) return [...found];
      const value = resolve(item);
      if (isObject(value)) found.add(value);
    }
  return [...found];
}

export function withVariantOffers(object: JsonObject, resolve: Resolve): JsonObject {
  if (!isEmpty(object.offers) || isEmpty(object.hasVariant)) return object;
  const variants = distinctObjects([object.hasVariant], resolve);
  const offers = distinctObjects(
    variants.map((variant) => variant.offers),
    resolve,
  );
  return offers.length ? { ...object, offers } : object;
}

export function imageUrls(value: unknown): string[] | undefined {
  if (isEmpty(value)) return undefined;
  return (Array.isArray(value) ? value : [value])
    .map((image) =>
      isObject(image)
        ? firstString(image.contentUrl) ||
          relationshipUrl(image.url) ||
          relationshipUrl(image['@id'])
        : firstString(image),
    )
    .filter(Boolean);
}

function offerList(object: JsonObject, resolve: Resolve): JsonObject[] {
  const listed = distinctObjects([object.offers], resolve);
  if (!listed.length) return [object];
  const nested = distinctObjects(
    listed.map((offer) => offer.offers),
    resolve,
  );
  return [...new Set([...listed, ...nested])];
}

const LIST_PRICE_TYPES = ['listprice', 'strikethroughprice', 'msrp'];
const listPriceSpec = (spec: JsonObject) =>
  LIST_PRICE_TYPES.some((type) => scalarText(spec.priceType).toLowerCase().includes(type));
const otherPriceRole = (price: JsonObject) =>
  sd.non_selling_price_properties.some((key) => !isEmpty(price[key]));

function offerPrices(offers: JsonObject[], resolve: Resolve) {
  const selling = offers.filter((offer) => !otherPriceRole(offer));
  const specs = distinctObjects(
    selling.map((offer) => offer.priceSpecification),
    resolve,
  ).filter((spec) => !otherPriceRole(spec));
  return {
    price: values([
      ...selling.flatMap((offer) => [offer.price, offer.lowPrice, offer.highPrice]),
      ...specs.filter((spec) => !listPriceSpec(spec)).map((spec) => spec.price),
    ]),
    price_currency: values([
      ...selling.map((offer) => offer.priceCurrency),
      ...specs.map((spec) => spec.priceCurrency),
    ]),
    list_price: values(specs.filter(listPriceSpec).map((spec) => spec.price)),
  };
}

function productGroup(object: JsonObject, resolve: Resolve): string[] {
  const parent = firstObject(resolve(object.isVariantOf));
  return values([
    object.productGroupID,
    object.inProductGroupWithID,
    parent.productGroupID,
    relationshipUrl(parent['@id']),
  ]);
}

const SCALE = 5;

function rating(object: JsonObject, resolve: Resolve) {
  const aggregate = firstObject(resolve(object.aggregateRating));
  const count = values(aggregate.reviewCount)[0] ?? values(aggregate.ratingCount)[0] ?? '';
  const review_count = count ? [count] : [];
  const stated = values(aggregate.ratingValue)[0] ?? '';
  if (!stated || (count && Number(count) === 0)) return { rating: [], review_count };
  const best = values(aggregate.bestRating)[0];
  const scaled = Number(stated) * (SCALE / Number(best));
  const value = !best || Number(best) === SCALE ? stated : String(Math.round(scaled * 100) / 100);
  return { rating: Number.isFinite(Number(value)) ? [value] : [], review_count };
}

function attributes(object: JsonObject, offers: JsonObject[], resolve: Resolve) {
  const offerCondition = values(offers.map((offer) => offer.itemCondition));
  return {
    color: values(object.color),
    material: values(object.material),
    gender: values(firstObject(resolve(object.audience)).suggestedGender),
    condition: offerCondition.length ? offerCondition : values(object.itemCondition),
    product_id: values(object.productID),
  };
}

export function productEnrichment(object: JsonObject, resolve: Resolve): SchemaProduct {
  const offers = offerList(object, resolve);
  const offer = firstObject(resolve(object.offers));
  const source = Object.keys(offer).length ? offer : object;
  return {
    ...offerPrices(offers, resolve),
    group_id: productGroup(object, resolve),
    sku: values(object.sku),
    gtin: values(['gtin', 'gtin8', 'gtin12', 'gtin13', 'gtin14'].map((key) => object[key])),
    brand: values(resolve(object.brand)),
    mpn: values(object.mpn),
    price_valid_until: values(source.priceValidUntil),
    availability: values(offers.map((item) => item.availability)),
    variants: [...values(object.hasVariant), ...values(object.isVariantOf)],
    ratings: [...values(object.aggregateRating), ...values(object.review)],
    ...rating(object, resolve),
    ...attributes(object, offers, resolve),
    shipping: Boolean(offer.shippingDetails),
    returns: Boolean(offer.hasMerchantReturnPolicy),
  };
}
