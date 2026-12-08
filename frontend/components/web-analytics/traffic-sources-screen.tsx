import { useState } from 'react';

import { Section, SectionHeader, SectionStack, SectionTitle } from '@/components/ui/section';
import { TabPanel, Tabs, TabsRoot } from '@/components/ui/tabs';
import type { ReadyWebAnalyticsReport, WebAnalyticsSeries } from '@/lib/api/web-analytics';
import { stringUrlCodec, useUrlState } from '@/lib/navigation/url-state';
import { CAMPAIGN_TABS, SOURCE_TABS } from '@/lib/web-analytics/views';
import { BreakdownTable } from './breakdown-table';
import { MAX_CHART_LINES, SeriesTrend } from './trend-chart';
import { WebAnalyticsPage } from './web-analytics-page';

type SourceTab = (typeof SOURCE_TABS)[number]['value'];
type CampaignTab = (typeof CAMPAIGN_TABS)[number]['value'];

const tabCodec = stringUrlCodec<SourceTab>(
  SOURCE_TABS.map((tab) => tab.value),
  'channel',
);

export function TrafficSourcesScreen() {
  const [tab, setTab] = useUrlState('tab', tabCodec);
  return (
    <TabsRoot value={tab} onValueChange={setTab}>
      <WebAnalyticsPage
        tabs={{ ariaLabel: 'Traffic source views', items: SOURCE_TABS }}
        shape={{ kind: 'chart' }}
      >
        {(report) => <TrafficSources tab={tab} report={report} />}
      </WebAnalyticsPage>
    </TabsRoot>
  );
}

function TrafficSources({
  tab,
  report,
}: Readonly<{ tab: SourceTab; report: ReadyWebAnalyticsReport }>) {
  switch (tab) {
    case 'channel':
      return (
        <ChartedBreakdown
          key="channel"
          title="Channels"
          kind="channel"
          series={report.channel_trend}
          report={report}
        />
      );
    case 'source':
      return (
        <ChartedBreakdown
          key="source"
          title="Sources"
          kind="source"
          series={report.source_trend}
          report={report}
        />
      );
    case 'campaign':
      return <Campaigns report={report} />;
    default: {
      const exhaustive: never = tab;
      return exhaustive;
    }
  }
}

function ChartedBreakdown({
  title,
  kind,
  series,
  report,
}: Readonly<{
  title: string;
  kind: 'channel' | 'source';
  series: readonly WebAnalyticsSeries[];
  report: ReadyWebAnalyticsReport;
}>) {
  const [chosen, setChosen] = useState<ReadonlySet<string> | null>(null);
  const picked = pickedKeys(chosen, series);
  const charted = series.filter((line) => picked.has(line.key));
  const chartable = new Set(series.map((line) => line.key));
  return (
    <SectionStack>
      <Section aria-labelledby={`web-analytics-${kind}-trend`} tray>
        <SectionHeader>
          <SectionTitle id={`web-analytics-${kind}-trend`}>{`${title} over time`}</SectionTitle>
        </SectionHeader>
        <SeriesTrend report={report} series={charted} label={`Visits by ${title.toLowerCase()}`} />
      </Section>
      <BreakdownTable
        kind={kind}
        title={title}
        breakdown={report.breakdowns[kind]}
        picker={{ picked, chartable, limit: MAX_CHART_LINES, onChange: setChosen }}
      />
    </SectionStack>
  );
}

function pickedKeys(
  chosen: ReadonlySet<string> | null,
  series: readonly WebAnalyticsSeries[],
): ReadonlySet<string> {
  const present = series.map((line) => line.key);
  const kept = chosen === null ? [] : present.filter((key) => chosen.has(key));
  if (chosen !== null && (kept.length > 0 || chosen.size === 0)) return new Set(kept);
  return new Set(present.slice(0, MAX_CHART_LINES));
}

function Campaigns({ report }: Readonly<{ report: ReadyWebAnalyticsReport }>) {
  const [tab, setTab] = useState<CampaignTab>('medium');
  return (
    <Section aria-label="Campaigns" tray>
      <Tabs
        value={tab}
        onValueChange={setTab}
        items={CAMPAIGN_TABS}
        ariaLabel="Campaign breakdowns"
      >
        {CAMPAIGN_TABS.map((item) => (
          <TabPanel key={item.value} value={item.value}>
            {tab === item.value ? (
              <BreakdownTable kind={item.value} breakdown={report.breakdowns[item.value]} />
            ) : null}
          </TabPanel>
        ))}
      </Tabs>
    </Section>
  );
}
