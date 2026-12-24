import { z } from 'zod';

import { responseObject, uuid } from './core.ts';

export const coverageStateSchema = z.enum(['complete', 'partial', 'unknown']);

export const architecturePageKindSchema = responseObject({
  page_kind: z.string(),
  page_count: z.number().int(),
  indexable_count: z.number().int().nullable(),
  indexable_checked_count: z.number().int().default(0),
  orphan_count: z.number().int().nullable(),
});

export const architectureNodeSchema = responseObject({
  site_url_id: uuid(),
  url: z.string(),
  title: z.string(),
  page_kind: z.string(),
  parent_site_url_id: uuid().nullable(),
  parent_source: z.enum(['breadcrumb', 'explicit_structure', 'url_parent', 'unknown']),
});

const architectureOrphanPageSchema = responseObject({
  site_url_id: uuid(),
  url: z.string(),
  title: z.string(),
  page_kind: z.string(),
});

const architectureInternalLinkingSchema = responseObject({
  internal_link_count: z.number().int(),
  content_link_count: z.number().int(),
  pages_with_incoming_count: z.number().int(),
  pages_with_incoming_percentage: z.number().nullable(),
  orphan_page_count: z.number().int().nullable(),
  orphan_pages: z.array(architectureOrphanPageSchema).default([]),
});

export const architectureSchema = responseObject({
  state: z.enum(['available', 'unavailable']),
  crawl_id: uuid().nullable(),
  coverage_state: coverageStateSchema,
  page_count: z.number().int(),
  page_kinds: z.array(architecturePageKindSchema),
  nodes: z.array(architectureNodeSchema),
  internal_linking: architectureInternalLinkingSchema,
  architecture_formula_version: z.string(),
  limitations: z.array(z.string()),
  coverage_reasons: z.array(z.string()).default([]),
});

export type CoverageState = z.infer<typeof coverageStateSchema>;
export type ArchitecturePageKind = z.infer<typeof architecturePageKindSchema>;
export type ArchitectureNode = z.infer<typeof architectureNodeSchema>;
export type SiteArchitecture = z.infer<typeof architectureSchema>;
