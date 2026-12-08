import { z } from 'zod';

import { fitsIndexKey } from '../db/index-key.ts';

const countries = z.array(z.string()).catch([]);
const text = z.string().catch('');

const priceSchema = z.object({
  amountMicros: z.union([z.string(), z.number()]),
  currencyCode: z.string(),
});

const attributesSchema = z.object({
  title: text.optional(),
  description: text.optional(),
  link: text.optional(),
  imageLink: text.optional(),
  additionalImageLinks: z.array(z.string()).catch([]).optional(),
  brand: text.optional(),
  gtins: z.array(z.string()).catch([]).optional(),
  mpn: text.optional(),
  itemGroupId: text.optional(),
  productTypes: z.array(z.string()).catch([]).optional(),
  price: priceSchema.optional().catch(undefined),
});

const severities = {
  DISAPPROVED: 'disapproved',
  DEMOTED: 'demoted',
  NOT_IMPACTED: 'not_impacted',
  SEVERITY_UNSPECIFIED: 'unspecified',
} as const;
const severitySchema = z
  .enum(['DISAPPROVED', 'DEMOTED', 'NOT_IMPACTED', 'SEVERITY_UNSPECIFIED'])
  .catch('SEVERITY_UNSPECIFIED');

const issueSchema = z
  .object({
    code: text.default(''),
    severity: severitySchema.default('SEVERITY_UNSPECIFIED'),
    resolution: text.default(''),
    attribute: text.default(''),
    reportingContext: text.default(''),
    description: text.default(''),
    detail: text.default(''),
    documentation: text.default(''),
    applicableCountries: countries.default([]),
  })
  .transform((issue) => ({
    code: issue.code,
    severity: severities[issue.severity],
    resolution: issue.resolution,
    attribute: issue.attribute,
    reporting_context: issue.reportingContext,
    description: issue.description,
    detail: issue.detail,
    documentation: issue.documentation,
    countries: issue.applicableCountries,
  }));

const destinationSchema = z
  .object({
    reportingContext: text.default(''),
    approvedCountries: countries.default([]),
    pendingCountries: countries.default([]),
    disapprovedCountries: countries.default([]),
  })
  .transform((status) => ({
    reporting_context: status.reportingContext,
    approved: status.approvedCountries,
    pending: status.pendingCountries,
    disapproved: status.disapprovedCountries,
  }));

const merchantProductSchema = z.object({
  name: z.string().min(1),
  offerId: text.default(''),
  productAttributes: attributesSchema.catch({}).default({}),
  productStatus: z
    .object({
      destinationStatuses: z.array(destinationSchema).default([]),
      itemLevelIssues: z.array(issueSchema).default([]),
    })
    .default({ destinationStatuses: [], itemLevelIssues: [] }),
});
export type MerchantProduct = z.infer<typeof merchantProductSchema>;

const NAME_MAX_CHARS = 1024;

export function storableName(name: string): boolean {
  return name.length <= NAME_MAX_CHARS && fitsIndexKey(name);
}

const pageSchema = z.object({ products: z.array(z.unknown()).default([]) });

export function merchantProducts(payload: unknown): {
  products: MerchantProduct[];
  invalid: number;
} {
  const products: MerchantProduct[] = [];
  let invalid = 0;
  for (const raw of pageSchema.parse(payload).products) {
    const parsed = merchantProductSchema.safeParse(raw);
    if (parsed.success) products.push(parsed.data);
    else invalid += 1;
  }
  return { products, invalid };
}

export function merchantPageSize(payload: unknown): number {
  return pageSchema.parse(payload).products.length;
}

function decimalPrice(micros: string | number): string {
  const digits = String(micros).trim();
  if (!/^-?\d+$/u.test(digits)) return '';
  const negative = digits.startsWith('-');
  const padded = digits.replace('-', '').padStart(7, '0');
  const units = padded.slice(0, -6);
  let fraction = padded.slice(-6);
  while (fraction.endsWith('0')) fraction = fraction.slice(0, -1);
  const sign = negative ? '-' : '';
  const decimals = fraction ? `.${fraction}` : '';
  return `${sign}${units}${decimals}`;
}

function feedPrice(price: MerchantProduct['productAttributes']['price']) {
  const value = price ? decimalPrice(price.amountMicros) : '';
  return price && value ? { price: { value, currency: price.currencyCode } } : {};
}

export function feedEntry(product: MerchantProduct) {
  const attributes = product.productAttributes;
  return {
    offerId: product.offerId,
    title: attributes.title ?? '',
    description: attributes.description ?? '',
    link: attributes.link ?? '',
    imageLink: attributes.imageLink ?? '',
    additionalImageLinks: attributes.additionalImageLinks ?? [],
    brand: attributes.brand ?? '',
    gtin: attributes.gtins?.[0] ?? '',
    mpn: attributes.mpn ?? '',
    itemGroupId: attributes.itemGroupId ?? '',
    productTypes: attributes.productTypes ?? [],
    ...feedPrice(attributes.price),
  };
}

export function feedGroupKey(product: MerchantProduct, rowNumber: number): string {
  const group = product.productAttributes.itemGroupId;
  return group ? `group:${group}` : `row:${rowNumber}`;
}
