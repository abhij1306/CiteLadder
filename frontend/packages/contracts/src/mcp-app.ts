import { z } from 'zod';

export const analyticsSelectionSchema = z.strictObject({
  project_id: z.uuid().describe('A project id that list_projects returned.'),
  view: z.enum(['overview', 'trends', 'sources', 'site_health']).default('overview'),
  audit_id: z
    .uuid()
    .describe('Overview or sources: a run id (audit_id); omit for the latest run.')
    .nullish(),
  snapshot_id: z
    .uuid()
    .describe('Site Health only: a snapshot id; omit for the latest crawl.')
    .nullish(),
  engine: z
    .string()
    .trim()
    .min(1)
    .describe('Show one engine only, such as chatgpt; omit for every engine.')
    .nullish(),
  cohort: z
    .enum(['core', 'comparison', 'all'])
    .default('core')
    .describe('core is the scored prompts (the default); comparison is reported separately.'),
  from_at: z.iso
    .datetime({ offset: true })
    .describe('Trends only: start of the window; omitted, the default window before to_at.')
    .nullish(),
  to_at: z.iso
    .datetime({ offset: true })
    .describe('Trends only: end of the window; omitted, now.')
    .nullish(),
  transport_model: z
    .string()
    .trim()
    .min(1)
    .describe('Trends only: keep only runs answered by this model.')
    .nullish(),
  retrieval_enabled: z
    .boolean()
    .describe('Trends only: true keeps runs with web search on, false runs without it.')
    .nullish(),
  competitor: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe('Overview or trends: a competitor exactly as the rankings name it, to highlight.')
    .nullish(),
  level: z
    .enum(['domain', 'url'])
    .default('domain')
    .describe('Sources only: domain lists publishers (the default); url lists pages.'),
  domain: z
    .string()
    .trim()
    .min(1)
    .max(253)
    .describe('Sources only: a cited domain such as example.com, to list its pages.')
    .nullish(),
  cursor: z
    .string()
    .max(8192)
    .describe('Sources only: the next_cursor a previous page returned.')
    .nullish(),
  limit: z.number().int().min(1).max(200).default(50).describe('Sources only: rows per page.'),
});
export type AnalyticsSelection = z.infer<typeof analyticsSelectionSchema>;

export function analyticsAppPath(view: AnalyticsSelection['view']): string {
  switch (view) {
    case 'overview':
    case 'trends':
      return '/insights';
    case 'sources':
      return '/visibility';
    case 'site_health':
      return '/site';
    default: {
      const exhaustive: never = view;
      return exhaustive;
    }
  }
}

const applicationUrl = z.url().refine((value) => {
  const url = new URL(value);
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
});

const analyticsResultSchema = z.object({
  surface: z.literal('citeladder_analytics'),
  selection: analyticsSelectionSchema,
  evidence: z.record(z.string(), z.json()),
  links: z.object({ application: applicationUrl }),
});
export type AnalyticsResult = z.infer<typeof analyticsResultSchema>;

const rankedBrandSchema = z.object({
  name: z.string(),
  is_brand: z.boolean(),
  mention_rate: z.number().nullable(),
});

export const mcpVisibilityOverviewSchema = z.object({
  created_at: z.string(),
  visibility_rate: z.number().nullable().optional(),
  owned_citation_rate: z.number().nullable().optional(),
  rankings: z.array(rankedBrandSchema),
});
export type McpVisibilityOverview = z.input<typeof mcpVisibilityOverviewSchema>;

export const mcpVisibilityTrendSchema = z.array(
  z.object({
    audit_id: z.uuid().nullable(),
    completed_at: z.string(),
    comparison_key: z.string().nullable().optional(),
    brand_mention_rate: z.number().nullable(),
    rankings: z.array(rankedBrandSchema),
    analyzer_versions: z.array(z.string()),
    scoring_rule_versions: z.array(z.string()),
    spans_version_boundary: z.boolean(),
  }),
);
export type McpVisibilityTrend = z.input<typeof mcpVisibilityTrendSchema>;

export const mcpVisibilitySourcesSchema = z.object({
  state: z.literal('available'),
  items: z.array(z.object({ key: z.string(), annotations: z.number().int() })),
});
export type McpVisibilitySources = z.input<typeof mcpVisibilitySourcesSchema>;

const mcpSiteSnapshotSchema = z.object({
  state: z.literal('available'),
  observed_at: z.string(),
  scores: z.object({
    web_fundamentals: z.number().nullable(),
    aeo_readiness: z.number().nullable(),
    aeo_measurement_coverage: z.number().nullable(),
  }),
  top_issues: z
    .array(z.looseObject({ rule_id: z.string(), title: z.string(), affected_pages: z.number() }))
    .nullable(),
});
export type McpSiteSnapshot = z.input<typeof mcpSiteSnapshotSchema>;
