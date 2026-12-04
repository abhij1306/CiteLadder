import { useState } from 'react';

import { AppGrid } from '@/components/ui/app-grid';
import { FigureStrip, type FigureSegment } from '@/components/ui/figure-strip';
import { FilterChoice } from '@/components/ui/filter-bar';
import { Section, SectionHeader, SectionStack, SectionTitle } from '@/components/ui/section';
import type { ReadyWebAnalyticsReport } from '@/lib/api/web-analytics';
import { absent, formatCount, formatPercent } from '@/lib/format';
import { GEOGRAPHY_TABS, SYSTEM_TABS, WEB_ANALYTICS_PATHS } from '@/lib/web-analytics/views';
import { BreakdownCard } from './breakdown-card';
import { MetricTrend, TREND_METRICS, type TrendMetric } from './trend-chart';
import { WebAnalyticsPage } from './web-analytics-page';
import { formatVisitDuration } from '@/lib/web-analytics/duration';

const SOURCE_CARD_TABS = [
  { value: 'channel', label: 'Channels' },
  { value: 'source', label: 'Sources' },
] as const;

const PAGE_CARD_TABS = [{ value: 'page', label: 'Top pages' }] as const;

export function WebAnalyticsOverviewScreen() {
  return (
    <WebAnalyticsPage shape={{ kind: 'figures', count: 5 }}>
      {(report) => <Overview report={report} />}
    </WebAnalyticsPage>
  );
}

function Overview({ report }: Readonly<{ report: ReadyWebAnalyticsReport }>) {
  return (
    <SectionStack>
      <FigureStrip label="Traffic totals" segments={totalSegments(report.totals)} />
      <TrafficTrend report={report} />
      <AppGrid layout="halves">
        <BreakdownCard
          id="web-analytics-sources"
          title="Traffic sources"
          tabs={SOURCE_CARD_TABS}
          report={report}
          href={WEB_ANALYTICS_PATHS.sources}
        />
        <BreakdownCard
          id="web-analytics-pages"
          title="Pages"
          tabs={PAGE_CARD_TABS}
          report={report}
          href={WEB_ANALYTICS_PATHS.pages}
        />
        <BreakdownCard
          id="web-analytics-geography"
          title="Geography"
          tabs={GEOGRAPHY_TABS}
          report={report}
          href={WEB_ANALYTICS_PATHS.geography}
        />
        <BreakdownCard
          id="web-analytics-systems"
          title="Browsers & systems"
          tabs={SYSTEM_TABS}
          report={report}
          href={WEB_ANALYTICS_PATHS.systems}
        />
      </AppGrid>
    </SectionStack>
  );
}

function totalSegments(totals: ReadyWebAnalyticsReport['totals']): FigureSegment[] {
  const count = (value: number | null) =>
    value === null ? absent('unavailable') : formatCount(value);
  return [
    { key: 'visitors', label: 'Visitors', value: count(totals.visitors) },
    { key: 'visits', label: 'Visits', value: count(totals.visits) },
    { key: 'views', label: 'Page views', value: count(totals.views) },
    { key: 'engagement', label: 'Engagement rate', value: formatPercent(totals.engagement_rate) },
    {
      key: 'duration',
      label: 'Visit duration',
      value:
        totals.average_session_seconds === null
          ? absent('unavailable')
          : formatVisitDuration(totals.average_session_seconds),
    },
  ];
}

function TrafficTrend({ report }: Readonly<{ report: ReadyWebAnalyticsReport }>) {
  const [picked, setPicked] = useState<TrendMetric>('visitors');
  const fallback: TrendMetric = report.channel === null ? 'visitors' : 'visits';
  const options =
    report.channel === null
      ? TREND_METRICS
      : TREND_METRICS.filter((option) => option.value === fallback);
  const metric = options.some((option) => option.value === picked) ? picked : fallback;
  return (
    <Section aria-labelledby="web-analytics-trend" tray>
      <SectionHeader
        actions={
          <FilterChoice
            label="Metric"
            value={metric}
            defaultValue={fallback}
            options={options}
            onChange={setPicked}
          />
        }
      >
        <SectionTitle id="web-analytics-trend">Traffic</SectionTitle>
      </SectionHeader>
      <MetricTrend report={report} metric={metric} />
    </Section>
  );
}
