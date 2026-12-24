import type { OverviewWidget } from '@citeladder/contracts/overview';

import type { DB } from '../generated/db-schema.ts';

export type ProjectRowTable = {
  [T in keyof DB]: DB[T] extends { id: unknown; workspace_id: unknown; project_id: unknown }
    ? T
    : never;
}[keyof DB];

export const projectReads = {
  default_benchmark_mode: 'controlled_localized',
  default_industry: 'General',
  default_repetitions: 1,
  overview_default_layout: [
    { key: 'project_state', size: 'full' },
    { key: 'movement', size: 'half' },
    { key: 'next_action', size: 'half' },
    { key: 'missing_prompts', size: 'full' },
    { key: 'ranked_actions', size: 'full' },
    { key: 'company_facts', size: 'full' },
  ] satisfies OverviewWidget[],
  CODE_OVERVIEW_LAYOUT_CONFLICT: 'overview_layout_conflict',
  overview_opportunity_rows: 8,
  overview_report_list_rows: 10,
  overview_report_render: { off_thread_min_bytes: 8_000, memory_mb: 256, timeout_ms: 60_000 },
  deletion: {
    batch_rows: 2000,
    projects_per_tick: 2,
    tick_ms: 4000,
    batched_tables: [
      'referral_classifications',
      'referral_events',
      'integration_metric_rows',
      'performance_dimension_stats',
      'traffic_page_stats',
      'traffic_query_stats',
      'site_issue_states',
      'site_sitemap_entries',
      'site_page_link_metrics',
      'monitored_site_urls',
      'site_page_analyses',
      'site_urls',
    ] as const satisfies readonly ProjectRowTable[],
  },
};
