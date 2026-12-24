import type {
  AnalyticsResult,
  AnalyticsSelection,
  McpSiteSnapshot,
  McpVisibilityOverview,
  McpVisibilitySources,
  McpVisibilityTrend,
} from '@citeladder/contracts/mcp-app';
import {
  defaulted,
  flag,
  integer,
  list,
  nullable,
  number,
  oneOf,
  optional,
  record,
  shape,
  text,
  trimmed,
  where,
  type Reader,
} from './read';

const literal = <const T extends string>(word: T) => oneOf([word]);
const maybe = <T>(read: Reader<T>) => optional(nullable(read));

export const readSelection = shape(
  {
    project_id: text,
    view: defaulted(oneOf(['overview', 'trends', 'sources', 'site_health']), 'overview'),
    audit_id: maybe(text),
    snapshot_id: maybe(text),
    engine: maybe(trimmed),
    cohort: defaulted(oneOf(['core', 'comparison', 'all']), 'core'),
    from_at: maybe(text),
    to_at: maybe(text),
    transport_model: maybe(trimmed),
    retrieval_enabled: maybe(flag),
    competitor: maybe(trimmed),
    level: defaulted(oneOf(['domain', 'url']), 'domain'),
    domain: maybe(trimmed),
    cursor: maybe(text),
    limit: defaulted(integer, 50),
  },
  true,
) satisfies Reader<AnalyticsSelection>;

const applicationUrl = where(text, (href) => {
  if (!URL.canParse(href)) return false;
  const url = new URL(href);
  const plain = url.origin + url.pathname + url.search + url.hash;
  return ['http:', 'https:'].includes(url.protocol) && url.href === plain;
});

export const readResult = shape({
  surface: literal('citeladder_analytics'),
  selection: readSelection,
  evidence: record,
  links: shape({ application: applicationUrl }),
}) satisfies Reader<Pick<AnalyticsResult, 'surface' | 'selection' | 'links'>>;
export type PanelResult = ReturnType<typeof readResult>;

const rankedBrand = shape({ name: text, is_brand: flag, mention_rate: nullable(number) });

export const readOverview = shape({
  created_at: text,
  visibility_rate: maybe(number),
  owned_citation_rate: maybe(number),
  rankings: list(rankedBrand),
}) satisfies Reader<McpVisibilityOverview>;

export const readTrend = list(
  shape({
    audit_id: nullable(text),
    completed_at: text,
    comparison_key: maybe(text),
    brand_mention_rate: nullable(number),
    rankings: list(rankedBrand),
    analyzer_versions: list(text),
    scoring_rule_versions: list(text),
    spans_version_boundary: flag,
  }),
) satisfies Reader<McpVisibilityTrend>;

export const readSources = shape({
  state: literal('available'),
  items: list(shape({ key: text, annotations: integer })),
}) satisfies Reader<McpVisibilitySources>;

export const readSite = shape({
  state: literal('available'),
  observed_at: text,
  scores: shape({
    web_fundamentals: nullable(number),
    aeo_readiness: nullable(number),
    aeo_measurement_coverage: nullable(number),
  }),
  top_issues: nullable(list(shape({ rule_id: text, title: text, affected_pages: number }))),
}) satisfies Reader<McpSiteSnapshot>;

export const readMissing = shape({
  state: literal('unavailable'),
  reason: oneOf(['no_completed_run', 'metrics_pending', 'no_measured_runs', 'no_site_snapshot']),
});
