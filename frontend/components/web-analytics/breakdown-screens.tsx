import { useMemo } from 'react';

import { TabsRoot } from '@/components/ui/tabs';
import type { WebAnalyticsBreakdownKind } from '@/lib/api/web-analytics';
import { stringUrlCodec, useUrlState } from '@/lib/navigation/url-state';
import { GEOGRAPHY_TABS, SYSTEM_TABS } from '@/lib/web-analytics/views';
import { BreakdownTable } from './breakdown-table';
import { WebAnalyticsPage } from './web-analytics-page';

type BreakdownTabs<T extends WebAnalyticsBreakdownKind> = readonly [
  Readonly<{ value: T; label: string }>,
  ...Readonly<{ value: T; label: string }>[],
];

function BreakdownScreen<T extends WebAnalyticsBreakdownKind>({
  tabs,
  ariaLabel,
}: Readonly<{ tabs: BreakdownTabs<T>; ariaLabel: string }>) {
  const codec = useMemo(
    () =>
      stringUrlCodec<T>(
        tabs.map((item) => item.value),
        tabs[0].value,
      ),
    [tabs],
  );
  const [tab, setTab] = useUrlState('tab', codec);
  return (
    <TabsRoot value={tab} onValueChange={setTab}>
      <WebAnalyticsPage tabs={{ ariaLabel, items: tabs }} shape={{ kind: 'table', columns: 5 }}>
        {(report) => <BreakdownTable key={tab} kind={tab} breakdown={report.breakdowns[tab]} />}
      </WebAnalyticsPage>
    </TabsRoot>
  );
}

export function GeographyScreen() {
  return <BreakdownScreen tabs={GEOGRAPHY_TABS} ariaLabel="Geography views" />;
}

export function SystemsScreen() {
  return <BreakdownScreen tabs={SYSTEM_TABS} ariaLabel="Browsers and systems views" />;
}
