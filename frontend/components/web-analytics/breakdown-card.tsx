import { useState } from 'react';

import { Section, SectionTitle } from '@/components/ui/section';
import { TabPanel, Tabs } from '@/components/ui/tabs';
import type { ReadyWebAnalyticsReport, WebAnalyticsBreakdownKind } from '@/lib/api/web-analytics';
import { BreakdownTable } from './breakdown-table';
import { QuietLink } from '@/components/ui/actions';

const CARD_ROWS = 6;

export function BreakdownCard<T extends WebAnalyticsBreakdownKind>({
  id,
  title,
  tabs,
  report,
  href,
}: Readonly<{
  id: string;
  title: string;
  tabs: readonly Readonly<{ value: T; label: string }>[];
  report: ReadyWebAnalyticsReport;
  href: string;
}>) {
  const [first] = tabs;
  const [tab, setTab] = useState<T | undefined>(first?.value);
  if (!first || tab === undefined) return null;
  return (
    <Section aria-labelledby={id} tray>
      <Tabs
        heading={<SectionTitle id={id}>{title}</SectionTitle>}
        value={tab}
        onValueChange={setTab}
        items={tabs}
        ariaLabel={`${title} breakdowns`}
        actions={<QuietLink href={href}>View all</QuietLink>}
      >
        {tabs.map((item) => (
          <TabPanel key={item.value} value={item.value}>
            {tab === item.value ? (
              <BreakdownTable
                kind={item.value}
                breakdown={report.breakdowns[item.value]}
                limit={CARD_ROWS}
                compact
              />
            ) : null}
          </TabPanel>
        ))}
      </Tabs>
    </Section>
  );
}
