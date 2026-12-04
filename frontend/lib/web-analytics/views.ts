import type { WebAnalyticsBreakdownKind, WebAnalyticsRange } from '@/lib/api/web-analytics';

export const WEB_ANALYTICS_RANGES = [
  { value: '30d', label: 'Last 30 days' },
  { value: '90d', label: 'Last 90 days' },
  { value: '1y', label: 'Last 12 months' },
] as const satisfies readonly { value: WebAnalyticsRange; label: string }[];

export const DEFAULT_WEB_ANALYTICS_RANGE: WebAnalyticsRange = '30d';

export const BREAKDOWN_LABELS: Readonly<Record<WebAnalyticsBreakdownKind, string>> = {
  channel: 'Channel',
  source: 'Source',
  medium: 'UTM medium',
  campaign: 'UTM campaign',
  term: 'UTM term',
  content: 'UTM content',
  page: 'Page',
  country: 'Country',
  city: 'City',
  browser: 'Browser',
  operating_system: 'Operating system',
  device: 'Device',
};

type BreakdownTab = Readonly<{ value: WebAnalyticsBreakdownKind; label: string }>;

export const SOURCE_TABS = [
  { value: 'channel', label: 'Channels' },
  { value: 'source', label: 'Sources' },
  { value: 'campaign', label: 'Campaigns' },
] as const satisfies readonly BreakdownTab[];

export const CAMPAIGN_TABS = [
  { value: 'medium', label: 'UTM medium' },
  { value: 'campaign', label: 'UTM campaign' },
  { value: 'term', label: 'UTM term' },
  { value: 'content', label: 'UTM content' },
] as const satisfies readonly BreakdownTab[];

export const GEOGRAPHY_TABS = [
  { value: 'country', label: 'Countries' },
  { value: 'city', label: 'Cities' },
] as const satisfies readonly BreakdownTab[];

export const SYSTEM_TABS = [
  { value: 'browser', label: 'Browsers' },
  { value: 'operating_system', label: 'Operating systems' },
  { value: 'device', label: 'Devices' },
] as const satisfies readonly BreakdownTab[];

export const WEB_ANALYTICS_PATHS = {
  overview: '/web-analytics',
  sources: '/web-analytics/sources',
  geography: '/web-analytics/geography',
  systems: '/web-analytics/systems',
  pages: '/pages',
} as const;
