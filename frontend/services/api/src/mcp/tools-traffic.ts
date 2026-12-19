import { z } from 'zod';
import { performanceDimensionSchema } from '@citeladder/contracts/performance';
import {
  webAnalyticsBreakdownKindSchema,
  webAnalyticsRangeSchema,
} from '@citeladder/contracts/web-analytics';
import { policy } from '../config.ts';
import { crawlLogs } from '../config/crawl-logs.ts';
import { mcpPolicy } from './config.ts';
import { resolutionOutcome } from '../routes/demand-contracts.ts';
import {
  aiTrafficInsights,
  aiTrafficPages,
  aiTrafficUrl,
  crawlLogsRead,
  performanceRead,
  queryEvidence,
  referrals,
  webAnalyticsRead,
} from './evidence-traffic.ts';
import { withCsvExport, sameNames } from './views-exports.ts';
import {
  optional,
  uuid,
  cursor,
  page,
  project,
  analyticsRange,
  dates,
  crawlPage,
  verification,
  folder,
  resource_class,
  projectTool,
} from './tool-definitions.ts';

export const trafficTools = {
  read_crawl_logs: projectTool({
    title: 'Read AI crawler visits',
    description: `Read the AI crawler requests your server logs recorded: which crawlers visited, what they fetched and what they got back, for the last ${crawlLogs.default_range} by default. Use read_ai_crawlability for robots permission and read_ai_traffic_pages for activity per page.`,
    notes: [
      'Failed-verification requests are left out unless verification asks for them.',
      'A connection awaiting_data or missing coverage means unknown, not zero.',
      'View requests without range or dates reads every retained day.',
      'Changing a filter needs a new first page; a continuation may change limit.',
    ],
    schema: z.strictObject({
      ...project,
      view: z
        .enum(['summary', 'crawlers', 'coverage', 'requests'])
        .default('summary')
        .describe(
          'summary is totals with a daily series by purpose (the default); crawlers is one row per AI crawler with status codes and verification; coverage is how complete each day of logs is; requests lists individual requests. All but summary are paged.',
        ),
      range: analyticsRange,
      ...dates,
      verification,
      bot_id: optional(
        z.string().describe('A bot_id the crawlers view returned; keep only that crawler.'),
      ),
      status: optional(
        z
          .int()
          .min(100)
          .max(599)
          .describe('An HTTP status code; keep only requests answered with it.'),
      ),
      folder,
      resource_class,
      ...crawlPage,
    }),
    read: async (read, args) => {
      const evidence = await crawlLogsRead(read, args);
      if (args.view !== 'crawlers' && args.view !== 'requests') return evidence;
      return withCsvExport(read, evidence, {
        path: `/ai-traffic/${args.view === 'crawlers' ? 'crawlers' : 'activity'}/export`,
        args,
        params: sameNames(
          'range',
          'start_date',
          'end_date',
          'verification',
          'bot_id',
          'status',
          'folder',
          'resource_class',
        ),
      });
    },
  }),
  read_ai_traffic_pages: projectTool({
    title: 'Read AI traffic by page',
    description: `Rank the project's own pages by AI activity: crawler requests, AI referral sessions, citations in AI answers and Site Health findings, for the last ${crawlLogs.default_range} by default. Use read_ai_traffic_url for one page's timeline.`,
    notes: [
      'Each measure carries its own coverage; a measure without a connected source is missing, not zero.',
      'observed_crawl_coverage says how complete the logs are.',
    ],
    schema: z.strictObject({
      ...project,
      range: analyticsRange,
      ...dates,
      folder,
      resource_class,
      verification,
      sort: optional(
        z
          .enum(['requests_desc', 'sessions_desc', 'key_events_desc', 'citations_desc', 'url_asc'])
          .describe(
            'Row order by one measure, highest first, or by URL; omit for the default. Filters (folder, resource_class, verification) apply first.',
          ),
      ),
      ...crawlPage,
    }),
    read: async (read, args) =>
      withCsvExport(read, await aiTrafficPages(read, args), {
        path: '/ai-traffic/pages/export',
        args,
        params: sameNames(
          'range',
          'start_date',
          'end_date',
          'folder',
          'resource_class',
          'verification',
          'sort',
        ),
      }),
  }),
  read_ai_traffic_url: projectTool({
    title: 'Read AI traffic for a URL',
    description: `Read the timeline of AI activity on one page of the project's own site, after read_ai_traffic_pages names it: crawler visits, AI referrals and citations by date, with coverage and errors, for the last ${crawlLogs.default_range} by default.`,
    notes: ['Each timeline is capped; provenance.bounded is true when a cap was hit.'],
    schema: z.strictObject({
      ...project,
      url: z
        .string()
        .trim()
        .min(1)
        .max(4096)
        .describe('A page URL on the project site, as read_ai_traffic_pages listed it.'),
      range: analyticsRange,
      ...dates,
    }),
    read: aiTrafficUrl,
  }),
  read_ai_traffic_insights: projectTool({
    title: 'Read AI traffic insights',
    description:
      'Read the patterns CiteLadder found by joining AI crawler, referral and citation data for one saved window, such as pages crawled but never visited from AI. Reads the newest saved 30-day window by default. Use read_ai_traffic_pages for page numbers.',
    notes: [
      'Patterns are co-occurrence, not cause.',
      `Each pattern lists the paths of up to ${mcpPolicy.insight_pattern_paths} pages; pages_omitted counts the rest.`,
      'Custom dates must match a saved window exactly.',
      'unavailable means no insight snapshot exists yet; coverage.notice says why, such as GA4 not being connected.',
    ],
    schema: z.strictObject({ ...project, range: analyticsRange, ...dates }),
    read: aiTrafficInsights,
  }),
  read_ai_referrals: projectTool({
    title: 'Read AI referral traffic',
    description:
      'Read the visits that arrived from AI assistants such as ChatGPT, from GA4: sessions, share of all traffic, key events and the top landing pages for a range. These are people clicking through; read_crawl_logs has crawler requests.',
    notes: [
      `Only the top ${mcpPolicy.referral_landing_pages} landing pages by sessions are listed; landing_page_count counts them all.`,
    ],
    schema: z.strictObject({ ...project, range: analyticsRange, ...dates }),
    read: referrals,
  }),
  read_web_analytics: projectTool({
    title: 'Read web analytics',
    description:
      "Read the site's Google Analytics 4 traffic for one preset range: visitors, visits, views, engagement, a daily series and breakdowns by channel, source, page, country, device and more. Use read_ai_referrals for AI assistant visits.",
    notes: [
      `Without breakdown each breakdown returns its top ${mcpPolicy.web_analytics_top_rows} rows and total_rows; with breakdown, up to ${policy.analytics.web_analytics.breakdown_rows} rows.`,
      'Unique visitors never add up across rows or days.',
      'With channel, daily visitors and views are null, not zero.',
      'A breakdown with kind not_synced has not been imported yet, which is not zero; capped true means a GA4 report hit the per-sync row cap and the tail is missing.',
    ],
    schema: z.strictObject({
      ...project,
      range: optional(webAnalyticsRangeSchema.describe('The preset window; 30d when omitted.')),
      channel: optional(
        z
          .string()
          .max(128)
          .describe('A GA4 default channel group from channel_options; omit for all traffic.'),
      ),
      breakdown: optional(
        webAnalyticsBreakdownKindSchema.describe('Return every row of this one breakdown.'),
      ),
    }),
    read: webAnalyticsRead,
  }),
  read_performance: projectTool({
    title: 'Read search performance',
    description:
      "Read the site's organic search performance from Search Console and GA4: clicks, impressions, CTR, position, sessions and key events, with a series and an optional comparison. Pass dimension for rows by query, page, country, device or day.",
    notes: [
      `The range defaults to ${policy.traffic.PERFORMANCE_DEFAULT_RANGE}, all imported data; most custom windows have no saved snapshot, so prefer the preset ranges.`,
      'Use read_query_evidence for queries matched to crawled pages and read_ai_referrals for traffic from AI assistants.',
    ],
    schema: z.strictObject({
      ...project,
      range: optional(z.enum(policy.traffic.PERFORMANCE_RANGES).describe('The reporting window.')),
      ...dates,
      granularity: optional(
        z
          .enum(policy.traffic.TRAFFIC_SNAPSHOT_GRANULARITIES)
          .describe('The bucket size of the totals over time.'),
      ),
      compare: optional(
        z
          .enum(policy.traffic.PERFORMANCE_COMPARE_MODES)
          .describe('The window to compare against; custom needs the compare dates.'),
      ),
      compare_start_date: optional(
        z.iso.date().describe('First day of a custom comparison window, inclusive.'),
      ),
      compare_end_date: optional(
        z.iso.date().describe('Last day of a custom comparison window, inclusive.'),
      ),
      dimension: optional(
        performanceDimensionSchema.describe('Break the totals down by this dimension, paged.'),
      ),
      sort: optional(
        z
          .string()
          .describe(
            `With dimension: one of ${policy.traffic.PERFORMANCE_SORT_WHITELIST.join(', ')}; prefix - for descending, such as -clicks.`,
          ),
      ),
      cursor,
      limit: optional(
        z
          .literal(policy.traffic.PERFORMANCE_PAGE_SIZE_OPTIONS)
          .describe('With dimension: rows per page.'),
      ),
    }),
    read: performanceRead,
  }),
  read_query_evidence: projectTool({
    title: 'Read queries by page',
    description:
      'Read the Search Console queries that bring searchers to each site page, matched to crawled pages, for one saved window (the latest by default). Use it to see which queries a page ranks for; for totals use read_performance.',
    notes: [
      'A window you pass must exactly match a saved one: read_demand returns them.',
      'With granularity window, each row is one query and page with totals over the whole window, largest impressions first; with granularity day, one query, page and day. Follow next_cursor until it is null before calling the list complete.',
      'resolution_outcome says how the page Search Console reported was matched to a crawled page.',
      'Country, device and search type are not broken out.',
    ],
    schema: z.strictObject({
      ...project,
      window_start: optional(
        z.iso
          .date()
          .describe(
            "First day of a saved window, inclusive: read_demand's window.start; omit both dates for the latest.",
          ),
      ),
      window_end: optional(
        z.iso
          .date()
          .describe("Last day of the same saved window, inclusive: read_demand's window.end."),
      ),
      query: optional(
        z
          .string()
          .describe('One search query, matched exactly ignoring case and spacing, not a search.'),
      ),
      site_url_id: optional(
        uuid.describe(
          'A page id (site_url_id) from read_site_pages or an earlier row; keep only its queries.',
        ),
      ),
      resolution_outcome: optional(
        resolutionOutcome.describe(
          'Keep only queries whose page match was exact, resolved (for example through a redirect or canonical), ambiguous or unresolved. All filters combine.',
        ),
      ),
      granularity: z
        .enum(['window', 'day'])
        .default('window')
        .describe(
          'window (the default) totals each query and page over the window; day lists the daily rows.',
        ),
      ...page,
    }),
    read: queryEvidence,
  }),
};
