import { StaleNotice } from '@/components/ui/retained-read';
import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';

import { DataSourceSetup } from '@/components/integrations/data-source-setup';
import { ReportPage } from '@/components/templates/report-page';
import { rangeFilter, singleFilter } from '@/components/ui/all-filters';
import { screenState, StateBlock } from '@/components/ui/state-block';
import type { TabRowProps } from '@/components/ui/tabs';
import { TabRow } from '@/components/ui/tabs';
import { ChartNoAxesColumn } from '@/lib/icons';
import {
  webAnalyticsQueries,
  type ReadyWebAnalyticsReport,
  type WebAnalyticsRange,
  type WebAnalyticsReport,
} from '@/lib/api/web-analytics';
import { formatWindowDate } from '@/lib/format';
import { optionalStringUrlCodec, stringUrlCodec, useUrlState } from '@/lib/navigation/url-state';
import { useProjectScope } from '@/lib/project/active-project-scope';
import { DEFAULT_WEB_ANALYTICS_RANGE, WEB_ANALYTICS_RANGES } from '@/lib/web-analytics/views';
import type { LoadingShape } from '@/components/ui/skeleton-block';
import { SavedViews } from './saved-views';

const rangeCodec = stringUrlCodec<WebAnalyticsRange>(
  WEB_ANALYTICS_RANGES.map((option) => option.value),
  DEFAULT_WEB_ANALYTICS_RANGE,
);

const isReady = (report: WebAnalyticsReport): report is ReadyWebAnalyticsReport =>
  report.kind === 'ready';

export function WebAnalyticsPage({
  tabs,
  shape,
  children,
}: Readonly<{
  tabs?: TabRowProps;
  shape: LoadingShape;
  children: (report: ReadyWebAnalyticsReport) => ReactNode;
}>) {
  const { workspaceId, projectId } = useProjectScope();
  const [range, setRange] = useUrlState('range', rangeCodec);
  const [channel, setChannel] = useUrlState('channel', optionalStringUrlCodec);
  const read = useQuery(webAnalyticsQueries.report({ workspaceId, projectId }, range, channel));
  const options = read.data?.kind === 'ready' ? read.data.channel_options : [];
  const state = screenState(read, {
    subject: 'web analytics',
    shape,
    hasMeasurement: isReady,
    notMeasured: {
      description:
        'Google Analytics 4 is connected. Visitors, sources, locations and devices appear here after the next GA4 sync.',
    },
  });
  const frame = {
    tabs: tabs ? <TabRow {...tabs} /> : undefined,
    filters: {
      filters: [
        rangeFilter({
          value: range,
          defaultValue: DEFAULT_WEB_ANALYTICS_RANGE,
          options: WEB_ANALYTICS_RANGES,
          onChange: setRange,
        }),
        singleFilter({
          id: 'channel',
          label: 'Channel',
          allLabel: 'All channels',
          value: channel,
          options: options.map((option) => ({ value: option, label: option })),
          onChange: setChannel,
        }),
      ],
      status: read.data?.kind === 'ready' ? windowCaption(read.data) : undefined,
      actions: <SavedViews range={range} channel={channel} />,
    },
  };
  return (
    <ReportPage {...frame}>
      <DataSourceSetup
        required={['ga4']}
        title="Connect Google Analytics 4"
        unconnected={{ heading: 'Connect Google Analytics 4', icon: ChartNoAxesColumn }}
        whenReady={
          <>
            <StaleNotice read={read} subject="web analytics" />
            {state.kind === 'ready' ? children(state.data) : <StateBlock {...state.state} />}
          </>
        }
      />
    </ReportPage>
  );
}

function windowCaption(report: ReadyWebAnalyticsReport): string {
  const window = `${formatWindowDate(report.window_start)} – ${formatWindowDate(report.window_end)}`;
  return report.capped ? `${window} · partial: the GA4 row limit was reached` : window;
}
