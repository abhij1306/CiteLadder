export const unavailableMeanings: ReadonlyMap<string, string> = new Map([
  ['no_completed_run', 'No run has finished yet.'],
  [
    'no_research_datasets',
    'No keyword or backlink research has saved a dataset for this project yet; connected and latest_run say how far it got.',
  ],
  [
    'metrics_pending',
    'The latest run has finished but its results are still being written, so they are not readable yet.',
  ],
  ['topic_not_measured', 'The run asked no prompt in that topic.'],
  ['no_measured_runs', 'No run fell in the window.'],
  ['no_site_snapshot', 'No crawl was analyzed yet; reading never starts one.'],
  ['no_site_crawl', 'No crawl exists.'],
  ['robots_not_observed', 'No robots.txt observation is recorded for this crawl.'],
  [
    'page_not_crawled',
    'The crawl has no page at that address; crawled_urls lists the nearest crawled addresses to try.',
  ],
  [
    'url_not_cited_in_selection',
    'The URL was not cited in that selection; it must match the cited URL exactly.',
  ],
  [
    'no_demand_snapshot',
    'No snapshot was built yet, usually because Search Console is not connected or still importing; read_integration_status says which.',
  ],
  ['no_tracked_keywords', 'No keyword is tracked yet.'],
  ['no_search_data', 'No search data source is connected.'],
  [
    'no_product_catalog',
    'The project has no product catalog; for a brand that sells no products, use read_visibility_overview for brand mentions instead.',
  ],
  [
    'not_connected',
    'No data source for this read is connected, or none recorded anything in the window: unknown, not zero. read_integration_status says which sources are connected.',
  ],
  ['url_not_joinable', 'The path cannot be matched to a page, for example a redacted path.'],
  [
    'no_ai_referrals_snapshot',
    'No referral snapshot is saved for the range, which is not zero; read_integration_status says why.',
  ],
  [
    'exact_query_evidence_window_not_projected',
    'The window does not match a saved one, which is not zero; read_demand returns the saved windows.',
  ],
  [
    'performance_range_not_projected',
    'No snapshot is saved for this custom window; use a preset range.',
  ],
  ['web_analytics_not_synced', 'No report is saved yet for this range or channel.'],
]);
