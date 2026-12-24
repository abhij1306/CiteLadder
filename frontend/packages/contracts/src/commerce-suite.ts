import { z } from 'zod';

import { actionStatusSchema } from './actions.ts';
import { buyerStageSchema } from './project.ts';

const uuid = z.uuid();
export const COMMERCE_TARGETS_MAX = 10;
export const shoppingShareSchema = z
  .strictObject({
    carousel: z.number().int().describe('ChatGPT answers that showed a product carousel.'),
    observed: z.number().int().describe('ChatGPT answers whose answer formats were read.'),
    share: z
      .number()
      .nullable()
      .describe('`carousel` / `observed`, 0–1. Null: no ChatGPT answer was read (not 0%).'),
  })
  .describe(
    'Shopping rate: how often ChatGPT answered with a product carousel. Other engines show none.',
  );
export const commerceTargetSchema = z.strictObject({
  kind: z.enum(['category', 'product']),
  id: uuid,
});
export const commerceTargetsSchema = z.array(commerceTargetSchema).min(1).max(COMMERCE_TARGETS_MAX);
export const commerceCategoryRoleSchema = z.enum(['hub', 'leaf', 'unknown']);
export const commerceCategorySchema = z.strictObject({
  id: uuid,
  name: z.string(),
  parent_id: uuid.nullable(),
  product_count: z.number().int(),
});
export const commerceProductSchema = z.strictObject({
  id: uuid,
  canonical_url: z.string(),
  name: z.string(),
  brand: z.string(),
  category_ids: z.array(uuid),
});
export const commerceProjectionSchema = z.strictObject({
  applicability: z.enum(['applicable', 'not_applicable', 'unknown']),
  in_flight: z.number().int(),
  failed: z.number().int(),
});
export const commerceCatalogSchema = z.strictObject({
  products: z.array(commerceProductSchema),
  product_total: z.number().int(),
  archived_total: z.number().int(),
  categories: z.array(commerceCategorySchema),
  projection: commerceProjectionSchema,
});
export const catalogImportSchema = z.strictObject({
  import_id: uuid,
  created: z.number().int(),
  updated: z.number().int(),
  unchanged: z.number().int(),
  rejected: z.number().int(),
  row_outcomes: z.array(
    z.strictObject({
      row_number: z.number().int(),
      status: z.enum(['created', 'updated', 'unchanged', 'rejected']),
      product_id: uuid.nullable(),
      error_code: z.string(),
      detail: z.string(),
    }),
  ),
});
const catalogImportFormatSchema = z.enum(['csv', 'merchant_center', 'shopify', 'bigcommerce']);
export const catalogStoreSyncSchema = z.strictObject({
  connection_id: uuid,
  store_hash: z.string(),
  sync: z
    .strictObject({
      id: uuid,
      status: z.enum([
        'queued',
        'leased',
        'running',
        'retry_wait',
        'succeeded',
        'failed',
        'cancelled',
      ]),
      error_code: z.string(),
      created_at: z.string(),
      completed_at: z.string().nullable(),
    })
    .nullable(),
  last_import: catalogImportSchema
    .extend({
      applied_at: z.string(),
      products_without_categories: z
        .number()
        .int()
        .optional()
        .describe(
          'Products imported without a category because the project holds the most it can.',
        ),
    })
    .nullable(),
});
export type CatalogStoreSync = z.infer<typeof catalogStoreSyncSchema>;
const catalogCategoryProposalSchema = z.strictObject({
  key: z.string(),
  name: z.string(),
  parent_key: z.string().nullable(),
  depth: z.number().int(),
  product_count: z.number().int(),
  existing: z.boolean(),
});
export const catalogImportStageSchema = z.strictObject({
  import_id: uuid,
  source_format: catalogImportFormatSchema,
  source_label: z.string(),
  products: z.number().int(),
  rejected: z.number().int(),
  categories: z.array(catalogCategoryProposalSchema),
  categories_left_out: z.number().int().optional(),
  result: catalogImportSchema.nullable(),
  partial_catalog: z
    .strictObject({ products_read: z.number().int() })
    .optional()
    .describe('Set when the store lists more products than one import reads.'),
});
export const competitorCandidateSchema = z.strictObject({
  id: uuid,
  target_kind: z.enum(['category', 'product']).nullable(),
  target_id: uuid.nullable(),
  canonical_url: z.string(),
  product_name: z.string(),
  brand_name: z.string(),
  evidence: z.record(z.string(), z.unknown()),
  source_kind: z.string(),
  state: z.enum(['pending', 'approved', 'rejected', 'excluded']),
  decision_at: z.string().nullable(),
});
export const competitorDiscoverySchema = z.strictObject({ task_ids: z.array(uuid) });
export const competitorDiscoveryTaskSchema = z.strictObject({
  id: uuid,
  target: commerceTargetSchema,
  status: z.string(),
  error_code: z.string(),
  terminal: z.boolean(),
});
export const buyerPromptSchema = z.strictObject({
  id: uuid,
  prompt_set_id: uuid,
  target: commerceTargetSchema,
  text: z.string(),
  branded: z.boolean(),
  buyer_stage: buyerStageSchema,
  context: z.string(),
  enabled: z.boolean(),
  approved_at: z.string().nullable(),
});
const shelfSnapshotSchema = z.strictObject({
  product_visibility: z.number().nullable(),
  share_of_shelf: z.number().nullable(),
  average_shelf_position: z.number().nullable(),
  first_position_win_rate: z.number().nullable(),
  successful_execution_count: z.number().int(),
  recognized_slot_count: z.number().int(),
  ranked_execution_count: z.number().int(),
  measured_at: z.string(),
});

export const commerceProductSourceSchema = z.enum(['catalog', 'all', 'competitors', 'archived']);
export const commerceProductIssuesFilterSchema = z.enum(['with_issues']);
export type CommerceProductIssuesFilter = z.infer<typeof commerceProductIssuesFilterSchema>;
const merchantCountriesSchema = z.array(z.string());
export const merchantCenterIssueSchema = z.strictObject({
  code: z.string(),
  severity: z.enum(['disapproved', 'demoted', 'not_impacted', 'unspecified']),
  resolution: z.string(),
  attribute: z.string(),
  reporting_context: z.string(),
  description: z.string(),
  detail: z.string(),
  documentation: z.string(),
  countries: merchantCountriesSchema,
});
export const merchantCenterDestinationSchema = z.strictObject({
  reporting_context: z.string(),
  approved: merchantCountriesSchema,
  pending: merchantCountriesSchema,
  disapproved: merchantCountriesSchema,
});
export const commerceMerchantCenterSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('not_synced') }),
  z.strictObject({ kind: z.literal('not_listed'), observed_at: z.string() }),
  z.strictObject({
    kind: z.literal('listed'),
    observed_at: z.string(),
    account_ref: z.string(),
    offers: z.array(
      z.strictObject({
        offer_id: z.string(),
        destinations: z.array(merchantCenterDestinationSchema),
        issues: z.array(merchantCenterIssueSchema),
      }),
    ),
  }),
]);
export type CommerceMerchantCenter = z.infer<typeof commerceMerchantCenterSchema>;
export const commerceLifecycleStateSchema = z.enum(['active', 'archived']);
export const commerceProductSortSchema = z.enum(['visibility', 'win_rate', 'position', 'name']);
export const commerceProductRowSchema = z.strictObject({
  holder_id: uuid,
  kind: z.enum(['owned', 'approved_competitor', 'ai_observed_competitor']),
  name: z.string(),
  brand: z.string(),
  url: z.string(),
  category_ids: z.array(uuid),
  visibility: z.number().nullable(),
  appearances: z.number().int(),
  ordered_appearances: z.number().int(),
  win_rate: z.number().nullable(),
  position: z.number().nullable(),
  mentioned_price: z.strictObject({
    median: z.number().nullable(),
    currency: z.string(),
    quoted: z.number().int(),
    other_currency: z.number().int(),
  }),
  rating: z.strictObject({
    median: z.number().nullable().describe('Median 0–5 rating the answers quoted.'),
    reviews: z.number().int().nullable().describe('Largest review count quoted with it.'),
  }),
  catalog_price: z
    .strictObject({
      min: z.number(),
      max: z.number(),
      list: z.number().nullable().describe('Original or list price shown beside a sale price.'),
      currency: z.string(),
    })
    .nullable(),
  catalog_rating: z
    .strictObject({
      value: z.number(),
      reviews: z.number().int().nullable(),
    })
    .nullable()
    .optional()
    .describe('The rating out of 5 the product page itself states, apart from `rating`.'),
  merchants: z.array(
    z.strictObject({ name: z.string(), domain: z.string(), count: z.number().int() }),
  ),
  feed: z
    .strictObject({
      gtin: z.boolean(),
      brand: z.boolean(),
      description_chars: z.number().int(),
      category_depth: z.number().int(),
      image_count: z.number().int().nullable(),
    })
    .nullable(),
  ai_revenue: z.number().nullable(),
  merchant_issues: z.number().int().nullable(),
});
export const commerceProductPageSchema = z.strictObject({
  window_days: z.number().int(),
  executions: z.number().int(),
  total: z.number().int(),
  revenue_currency: z.string().nullable(),
  items: z.array(commerceProductRowSchema),
  next_cursor: z.string().nullable(),
});
export const commerceProductContextSchema = z.strictObject({
  image_url: z.string().nullable(),
  summary: z.string(),
  competing: z.strictObject({
    products: z.array(
      z.strictObject({
        holder_id: uuid,
        name: z.string(),
        brand: z.string(),
        website_url: z.string().nullable(),
      }),
    ),
    product_count: z.number().int(),
    brands: z.array(
      z.strictObject({ brand: z.string(), share: z.number(), website_url: z.string().nullable() }),
    ),
    brand_count: z.number().int(),
  }),
  fan_out: z.strictObject({
    top: z.string().nullable(),
    total: z.number().int(),
    reported: z.number().int(),
  }),
});
export const commerceProductListSchema = commerceProductPageSchema.extend({
  items: z.array(commerceProductRowSchema.extend(commerceProductContextSchema.shape)),
});

const overviewMetrics = {
  visibility: z.number().nullable(),
  visibility_change: z.number().nullable(),
  appearances: z.number().int(),
  ordered_appearances: z.number().int(),
  win_rate: z.number().nullable(),
  position: z.number().nullable(),
};
export const commerceOverviewProductSchema = z.strictObject({
  holder_id: uuid,
  kind: commerceProductRowSchema.shape.kind,
  name: z.string(),
  brand: z.string(),
  ...overviewMetrics,
});
export const commerceOverviewBrandSchema = z.strictObject({
  brand: z.string(),
  owned: z.boolean(),
  ...overviewMetrics,
  slots: z.number().int(),
  share_of_shelf: z.number().nullable(),
});
export const commerceComparisonStatusSchema = z.enum([
  'comparable',
  'no_baseline',
  'no_observations',
  'changed_context',
  'identity_unavailable',
]);
const catalogLeftOutSchema = z
  .literal('too_large')
  .describe('Why the latest run in the window matched its answers without the catalog.');
export const commerceShoppingOverviewSchema = z.strictObject({
  window_days: z.number().int(),
  category: uuid.nullable(),
  executions: z.number().int(),
  brand_executions: z
    .number()
    .int()
    .optional()
    .describe(
      'Answers whose brand names were recorded, the denominator of brand visibility. Fewer than `executions` when some runs are older than that record: not measured, not zero.',
    ),
  catalog_left_out: catalogLeftOutSchema.optional(),
  comparison: z.strictObject({
    status: commerceComparisonStatusSchema,
    previous_executions: z.number().int(),
  }),
  slots: z.number().int(),
  brands: z.array(commerceOverviewBrandSchema),
  products: z.array(commerceOverviewProductSchema),
  most_visible: z.array(commerceOverviewProductSchema),
  least_visible: z.array(commerceOverviewProductSchema),
  merchants: z.array(
    z.strictObject({ name: z.string(), answers: z.number().int(), products: z.number().int() }),
  ),
  fanout: z.strictObject({
    answers: z.number().int(),
    answers_with_queries: z.number().int(),
    answers_without_search: z.number().int(),
    queries: z.array(z.strictObject({ query: z.string(), answers: z.number().int() })),
  }),
  category_shelf: shelfSnapshotSchema.nullable(),
  shopping: shoppingShareSchema,
  engines: z.array(z.string()).describe('Engines that answered in the window.'),
  trend: z
    .strictObject({
      days: z.array(z.strictObject({ date: z.string(), executions: z.number().int() })),
      brands: z.array(
        z.strictObject({
          brand: z.string(),
          owned: z.boolean(),
          visibility: z.array(z.number()).describe('One 0–1 share per entry of `days`.'),
        }),
      ),
    })
    .describe(
      'Brand visibility per UTC day whose answers had their brand names recorded, for your brand and the three most named rivals.',
    ),
});
export const commerceMarketplacesSchema = z.strictObject({
  window_days: z.number().int(),
  executions: z.number().int(),
  top_rank: z.number().int(),
  prompt_total: z.number().int(),
  prompts_in_top: z.number().int(),
  merchants: z.array(
    z.strictObject({ domain: z.string(), answers: z.number().int(), named: z.boolean() }),
  ),
  prompts: z.array(
    z.strictObject({
      prompt_id: uuid.nullable(),
      text: z.string(),
      topic: z.string().nullable(),
      answers: z.number().int(),
      ranks: z.array(z.strictObject({ domain: z.string(), rank: z.number().int().nullable() })),
      leader: z.strictObject({ brand: z.string(), owned: z.boolean() }).nullable(),
    }),
  ),
});
const holderKindSchema = commerceProductRowSchema.shape.kind;
const positionSchema = z.number().nullable();
const rankRangeSchema = z
  .strictObject({ best: z.number().int(), median: z.number(), worst: z.number().int() })
  .nullable();

export const commerceProductDetailSchema = z.strictObject({
  window_days: z.number().int(),
  ranks: rankRangeSchema,
  executions: z.number().int(),
  revenue_currency: z.string().nullable(),
  product: commerceProductRowSchema.extend({
    description: z.string(),
    image_url: z.string().nullable(),
    catalog: z
      .strictObject({
        lifecycle_state: commerceLifecycleStateSchema,
        price: z.number().nullable(),
        currency: z.string(),
        sku: z.string(),
        gtin: z.string(),
        mpn: z.string(),
        image_url: z.string(),
        categories: z.array(z.string()),
      })
      .nullable(),
  }),
  merchant_center: commerceMerchantCenterSchema.nullable(),
  competing: z.array(
    z.strictObject({
      holder_id: uuid,
      kind: holderKindSchema,
      name: z.string(),
      brand: z.string(),
      shared: z.number().int(),
      ahead: z.number().int(),
      position: positionSchema,
      ranks: rankRangeSchema,
      rating: commerceProductRowSchema.shape.rating,
    }),
  ),
  merchants: z.array(z.strictObject({ name: z.string(), count: z.number().int() })),
  sources: z.array(
    z.strictObject({
      url: z.string(),
      title: z.string(),
      domain: z.string(),
      count: z.number().int(),
    }),
  ),
  fan_out_queries: z.array(z.strictObject({ query: z.string(), count: z.number().int() })),
  prompts: z.array(
    z.strictObject({
      prompt_id: uuid.nullable(),
      text: z.string(),
      executions: z.number().int(),
      appearances: z.number().int(),
      visibility: z.number().nullable(),
      win_rate: z.number().nullable(),
      position: positionSchema,
    }),
  ),
  answers: z.array(
    z.strictObject({
      task_id: uuid,
      audit_id: uuid,
      prompt_id: uuid.nullable(),
      prompt_text: z.string(),
      engine: z.string(),
      completed_at: z.string(),
      rank: z.number().int().nullable(),
      outcome: z.enum(['won', 'lost', 'unranked']),
    }),
  ),
  answer_total: z.number().int(),
  trend: z
    .array(
      z.strictObject({
        date: z.string(),
        executions: z.number().int(),
        appearances: z.number().int(),
        visibility: z.number().nullable(),
        win_rate: z.number().nullable(),
      }),
    )
    .describe('One point per UTC day with prompt runs in the window, oldest first.'),
  rank_split: z
    .strictObject({
      first: z.number().int(),
      second: z.number().int(),
      third: z.number().int(),
      lower: z.number().int(),
    })
    .describe('Ranked prompt runs that named it, by the rank it held.'),
  actions: z.array(z.strictObject({ id: uuid, title: z.string(), status: actionStatusSchema })),
});

export type CommerceTarget = z.infer<typeof commerceTargetSchema>;
export type CommerceShoppingOverview = z.infer<typeof commerceShoppingOverviewSchema>;
export type ShoppingShare = z.infer<typeof shoppingShareSchema>;
export type CommerceComparisonStatus = z.infer<typeof commerceComparisonStatusSchema>;
export type CommerceMarketplaces = z.infer<typeof commerceMarketplacesSchema>;
export type CommerceOverviewProduct = z.infer<typeof commerceOverviewProductSchema>;
export type CommerceOverviewBrand = z.infer<typeof commerceOverviewBrandSchema>;
export type CommerceProductSource = z.infer<typeof commerceProductSourceSchema>;
export type CommerceLifecycleState = z.infer<typeof commerceLifecycleStateSchema>;
export type CommerceProductSort = z.infer<typeof commerceProductSortSchema>;
export type CommerceProductRow = z.infer<typeof commerceProductRowSchema>;
export type CommerceProductPage = z.infer<typeof commerceProductPageSchema>;
export type CommerceProductList = z.infer<typeof commerceProductListSchema>;
export type CommerceProductListRow = CommerceProductList['items'][number];
export type CommerceCatalog = z.infer<typeof commerceCatalogSchema>;
export type CommerceProduct = z.infer<typeof commerceProductSchema>;
export type CommerceProjection = z.infer<typeof commerceProjectionSchema>;
export type CatalogImport = z.infer<typeof catalogImportSchema>;
export type CatalogImportStage = z.infer<typeof catalogImportStageSchema>;
export type CatalogCategoryProposal = z.infer<typeof catalogCategoryProposalSchema>;
export type CompetitorCandidate = z.infer<typeof competitorCandidateSchema>;
export type CompetitorDiscoveryTask = z.infer<typeof competitorDiscoveryTaskSchema>;
export type BuyerPrompt = z.infer<typeof buyerPromptSchema>;
export type CommerceProductDetail = z.infer<typeof commerceProductDetailSchema>;
