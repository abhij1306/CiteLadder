import { z } from 'zod';

const texts = z.array(z.string());
const link = z.looseObject({ url: z.string(), title: z.string() });
const product = z.looseObject({
  name: texts,
  description: texts,
  brand: texts,
  price: texts,
  price_currency: texts,
  sku: texts,
  gtin: texts,
  mpn: texts,
  category: texts,
  availability: texts,
  variants: texts,
  list_price: texts.default([]),
  group_id: texts.default([]),
  image_count: z.number().int().nonnegative().nullable().default(null),
  images: texts.default([]),
  rating: texts.default([]),
  review_count: texts.default([]),
  color: texts.default([]),
  material: texts.default([]),
  gender: texts.default([]),
  condition: texts.default([]),
  product_id: texts.default([]),
});
const stateProduct = z.object({
  name: texts.default([]),
  price: texts.default([]),
  price_currency: texts.default([]),
  list_price: texts.default([]),
  sku: texts.default([]),
  gtin: texts.default([]),
  brand: texts.default([]),
});
const embeddedState = z.object({
  currencies: texts.default([]),
  product: stateProduct.default(stateProduct.parse({})),
});
const commerce = z.looseObject({
  breadcrumbs: texts,
  breadcrumb_links: z.array(link),
  product_cards: z.array(link),
  category_role: z.string(),
  visible_price: z.string(),
  visible_price_context: z.string().optional(),
  visible_list_price: z.string().optional(),
});
export const catalogFactsSchema = z.looseObject({
  title: z.string(),
  meta_description: z.string(),
  canonical_url: z.string(),
  robots: z.looseObject({ noindex: z.boolean().default(false) }).default({ noindex: false }),
  open_graph: z.record(z.string(), z.string()).default({}),
  twitter: z.record(z.string(), z.string()).default({}),
  product_meta: z.record(z.string(), z.string()).default({}),
  delivery: z.looseObject({ final_url: z.string().default('') }).default({ final_url: '' }),
  accessibility: z
    .looseObject({ document_language: z.string().default('') })
    .default({ document_language: '' }),
  hreflang_alternates: z
    .array(z.looseObject({ hreflang: z.string(), url: z.string() }))
    .default([]),
  structured_data: z.looseObject({ product }),
  commerce,
  embedded_state: embeddedState.default(embeddedState.parse({})),
  headings: z.looseObject({ h1_texts: texts }),
  links: z.looseObject({
    anchors: z.array(z.looseObject({ url: z.string(), region: z.string() })),
  }),
});
export type CatalogFacts = z.output<typeof catalogFactsSchema>;
