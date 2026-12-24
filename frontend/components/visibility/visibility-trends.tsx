import { SENTIMENT_MIN_CLASSIFIED } from '@citeladder/contracts/visibility';
import { isUnread, StaleNotice } from '@/components/ui/retained-read';
import { useId } from 'react';
import type { UseQueryResult } from '@tanstack/react-query';
import { FilterChoice } from '@/components/ui/filter-bar';
import { useDisplayTimeZone } from '@/lib/display-timezone';
import { Delta } from '@/components/ui/delta';
import { Inline, Stack } from '@/components/ui/layout';
import { InfoHint } from '@/components/ui/info-hint';
import { StateBlock } from '@/components/ui/state-block';
import { AreaChart } from '@/components/ui/area-chart';
import { type TrendSeries } from '@/components/ui/series-data';
import { RankedBrandMark } from '@/components/visibility/ranked-brand-mark';
import { ChartNotesAction } from '@/components/visibility/chart-notes';
import { Text } from '@/components/ui/typography';
import type {
  NetSentiment,
  RankingRow,
  Visibility,
  VisibilityTrendPoint,
} from '@citeladder/contracts';
import { formatPositionExact, formatRate } from '@/lib/visibility/dashboard';
import { sentimentFigureValue } from '@/lib/visibility/perception';
import {
  brandStanding,
  orderByVisibility,
  standingHeadline,
  winRateAbsence,
} from '@/lib/visibility/ranking';
import { useEngineCatalog } from '@/lib/providers/engines';
import {
  toChartPoints,
  toCompetitorSeries,
  toNamedChartPoints,
  toTrendEvents,
  trendAxis,
} from '@/lib/visibility/trends';
import { noObservations } from '@/lib/visibility/vocabulary';
import { type Absent, formatCount } from '@/lib/format';
import {
  POSITION_HINT,
  SHARE_OF_VOICE_HINT,
  VISIBILITY_METRICS,
  WIN_RATE_HINT,
} from '@/lib/config/visibility';
import { optionalStringUrlCodec, stringUrlCodec, useUrlState } from '@/lib/navigation/url-state';
import { Notice, readErrorProps } from '@/components/ui/notice';
import { Section, SectionContent, SectionHeader, SectionTitle } from '@/components/ui/section';
import { FigureStrip, type FigureSegment } from '@/components/ui/figure-strip';
import './visibility-trends.css';

export type Metric = (typeof VISIBILITY_METRICS)[number]['value'];

export const metricCodec = stringUrlCodec(
  VISIBILITY_METRICS.map((item) => item.value),
  'brand_mention_rate',
);

const ALL_BRANDS = '__all__';

export function InsightsLede({ selected }: Readonly<{ selected: Visibility }>) {
  const { headline, sub } = standingHeadline(brandStanding(selected.rankings));
  return (
    <Section aria-labelledby="insights-headline">
      <SectionHeader>
        <Inline align="baseline" wrap>
          <Text as="h2" variant="heading" id="insights-headline">
            {headline}
          </Text>
          {sub ? (
            <Text as="p" variant="description">
              {sub}
            </Text>
          ) : null}
        </Inline>
      </SectionHeader>
      <PooledSelectionNote selected={selected} />
      <HeadlineMetrics selected={selected} />
    </Section>
  );
}

function PooledSelectionNote({ selected }: Readonly<{ selected: Visibility }>) {
  const groups = selected.configuration_groups;
  if (selected.selection_mode !== 'range' || !groups) return null;
  const total = Object.values(groups).reduce((sum, count) => sum + count, 0);
  const pooled = selected.source_audit_ids?.length ?? 0;
  if (Object.keys(groups).length < 2 || pooled >= total) return null;
  return (
    <Notice tone="info">
      {`Counts ${pooled} of ${total} runs; ${total - pooled} used a different setup.`}
    </Notice>
  );
}

function HeadlineMetrics({ selected }: Readonly<{ selected: Visibility }>) {
  const brand = selected.rankings.find((row) => row.is_brand);
  const deltas = selected.comparison?.deltas;
  const unmeasured = noObservations(selected.counts?.state);
  const rate = (key: string, value: number | null | undefined) => {
    const change = deltas?.[key];
    return {
      value: unmeasured ?? formatRate(value ?? null),
      delta: change == null ? null : <Delta value={change} unit=" pp" />,
    };
  };
  const position = brand?.avg_position ?? selected.avg_position ?? null;
  const segments: FigureSegment[] = [
    {
      key: 'visibility',
      label: 'Visibility',
      marker: <InfoHint label="Visibility">The share of answers that name your brand.</InfoHint>,
      ...rate('visibility', selected.visibility_rate),
    },
    ...(brand?.sentiment == null ? [] : [sentimentFigure(brand.sentiment)]),
    ...(position == null
      ? []
      : [
          {
            key: 'avg_position',
            label: 'Position',
            marker: <InfoHint label="Position">{POSITION_HINT}</InfoHint>,
            value: formatPositionExact(position),
          },
        ]),
    winRateSegment(brand, unmeasured),
    {
      key: 'sov',
      label: 'Share of voice',
      marker: <InfoHint label="Share of voice">{SHARE_OF_VOICE_HINT}</InfoHint>,
      ...rate('sov', brand?.share_of_voice),
    },
  ];
  return <FigureStrip segments={segments} subLine />;
}

function sentimentFigure(sentiment: NetSentiment): FigureSegment {
  return {
    key: 'sentiment',
    label: 'Sentiment',
    marker: (
      <InfoHint label="Sentiment">
        {`Positive minus negative mentions of your brand, as a share of the classified ones, from −100 to +100. Shows from ${SENTIMENT_MIN_CLASSIFIED} classified mentions.`}
      </InfoHint>
    ),
    ...sentimentFigureValue(sentiment),
    sub: `${sentiment.classified} of ${sentiment.mentions} classified`,
  };
}

function winRateSegment(brand: RankingRow | undefined, unmeasured: Absent | null): FigureSegment {
  const answers = brand?.win_answers ?? null;
  const rate = brand?.win_rate ?? null;
  const wins = brand?.win_count ?? null;
  return {
    key: 'win_rate',
    label: 'Win rate',
    marker: <InfoHint label="Win rate">{WIN_RATE_HINT}</InfoHint>,
    value: unmeasured ?? (rate === null ? null : formatRate(rate)),
    missingState: winRateAbsence(brand),
    sub:
      answers && wins !== null
        ? `Named first in ${formatCount(wins)} of ${formatCount(answers)}`
        : null,
  };
}

export function BrandTrend({
  query,
  selected,
}: Readonly<{
  query: UseQueryResult<VisibilityTrendPoint[], unknown>;
  selected: Visibility;
}>) {
  const [metric, setMetric] = useUrlState('metric', metricCodec);
  const [focused, setFocused] = useUrlState('brand', optionalStringUrlCodec);
  return (
    <BrandTrendPanel
      query={query}
      selected={selected}
      metric={metric}
      onMetric={setMetric}
      focused={focused}
      onFocus={setFocused}
    />
  );
}

export function BrandTrendPanel({
  query,
  selected,
  metric,
  onMetric,
  focused,
  onFocus,
}: Readonly<{
  query: UseQueryResult<VisibilityTrendPoint[], unknown>;
  selected: Visibility;
  metric: Metric;
  onMetric: (metric: Metric) => void;
  focused: string | null;
  onFocus: (brand: string | null) => void;
}>) {
  const titleId = useId();
  const brands = orderByVisibility(selected.rankings);
  const focusedBrand = brands.some((row) => row.name === focused) ? focused : null;
  const brandName = selected.rankings.find((row) => row.is_brand)?.name ?? null;
  const focusedIsBrand = focusedBrand !== null && focusedBrand === brandName;
  const lines = (points: readonly VisibilityTrendPoint[], timeZone: string): TrendLines => ({
    name: focusedBrand ?? 'You',
    markName: focusedBrand === null || focusedIsBrand ? null : focusedBrand,
    lead:
      focusedBrand === null || focusedIsBrand
        ? toChartPoints({ points, metric, timeZone })
        : toNamedChartPoints({ points, metric, name: focusedBrand, timeZone }),
    series: focusedBrand === null ? toCompetitorSeries(points, metric) : [],
  });
  return (
    <Section aria-labelledby={titleId}>
      <SectionHeader
        actions={
          <>
            <FilterChoice
              label="Metric"
              value={metric}
              options={VISIBILITY_METRICS}
              onChange={onMetric}
            />
            <FilterChoice
              label="Focus"
              value={focusedBrand ?? ALL_BRANDS}
              defaultValue={ALL_BRANDS}
              options={[
                { value: ALL_BRANDS, label: 'All brands' },
                ...brands.map((row) => ({ value: row.name, label: row.name })),
              ]}
              onChange={(value) => onFocus(value === ALL_BRANDS ? null : value)}
            />
            <ChartNotesAction />
          </>
        }
      >
        <SectionTitle id={titleId}>Your brand over time</SectionTitle>
      </SectionHeader>
      <SectionContent>
        <TrendSection query={query} metric={metric} lines={lines} keyed lonePoint="plot" />
      </SectionContent>
    </Section>
  );
}

export type TrendLines = Readonly<{
  name: string;
  markName: string | null;
  lead: ReturnType<typeof toChartPoints>;
  series: readonly TrendSeries[];
}>;

type TrendSectionProps = Readonly<{
  query: UseQueryResult<VisibilityTrendPoint[], unknown>;
  metric: Metric;
  lines: (points: readonly VisibilityTrendPoint[], timeZone: string) => TrendLines;
  keyed: boolean;
  lonePoint: 'list' | 'plot';
}>;

export function TrendSection({ query, keyed, ...chart }: TrendSectionProps) {
  if (query.isPending)
    return (
      <StateBlock kind="loading" label="Loading the history…" shape={{ kind: 'chart', keyed }} />
    );
  if (isUnread(query))
    return (
      <Notice
        kind="read"
        {...readErrorProps(query)}
        title="Couldn't load the history"
        fallback="The request failed or timed out."
      />
    );
  return (
    <>
      <StaleNotice read={query} subject="the history" />
      {query.data.length ? (
        <VisibilityTrendChart points={query.data} busy={query.isFetching} {...chart} />
      ) : (
        <StateBlock kind="empty" inline message="No runs in this period." />
      )}
    </>
  );
}

function VisibilityTrendChart({
  points,
  metric,
  lines,
  lonePoint,
  busy,
}: Omit<TrendSectionProps, 'query' | 'keyed'> &
  Readonly<{ points: readonly VisibilityTrendPoint[]; busy: boolean }>) {
  const timeZone = useDisplayTimeZone();
  const { label: engineLabel } = useEngineCatalog();
  const metricLabel =
    VISIBILITY_METRICS.find((item) => item.value === metric)?.label ?? 'Visibility';
  const { name, markName, lead, series } = lines(points, timeZone);
  const axis = trendAxis(metric, [
    lead.map((point) => point.value),
    ...series.map((line) => line.values),
  ]);
  const chartPoints = lead.map((point) => ({
    ...point,
    value: axis.plot(point.value),
    label: `${point.dateLabel} · ${axis.format(point.value)}`,
    axisLabel: point.label,
  }));
  const events = toTrendEvents(points, { timeZone, engineLabel });
  return (
    <Stack aria-busy={busy}>
      <AreaChart
        label={`${metricLabel} over time`}
        name={name}
        mark={<RankedBrandMark rows={points.at(-1)?.rankings} name={markName} />}
        data={chartPoints}
        series={series.map((line) => ({
          ...line,
          mark: <RankedBrandMark rows={points.at(-1)?.rankings} name={line.label} />,
          values: line.values.map(axis.plot),
        }))}
        legend={false}
        events={events}
        eventLegend
        yMin={axis.yMin}
        yMax={axis.yMax}
        yFormat={axis.tick}
        format={(plotted) => axis.format(axis.unplot(plotted))}
        lonePoint={lonePoint}
      />
    </Stack>
  );
}
