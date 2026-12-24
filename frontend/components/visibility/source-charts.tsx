import { isUnread, StaleNotice } from '@/components/ui/retained-read';
import type { UseQueryResult } from '@tanstack/react-query';

import { BusyRung } from '@/components/ui/rung-meter';
import { ChartFrame } from '@/components/ui/chart-frame';
import { ShapeSkeleton } from '@/components/ui/skeleton-block';
import { PartDonut, type Part } from '@/components/ui/part-donut';
import { AreaChart } from '@/components/ui/area-chart';
import { type TrendSeries } from '@/components/ui/series-data';
import { BrandMark } from '@/components/ui/brand-mark';
import { formatCount, formatDisplayShortDate, percentText } from '@/lib/format';
import {
  hostOf,
  otherValues,
  seriesCeiling,
  toChartSeries,
  type typeSlices,
  unknownShares,
} from '@/lib/visibility/sources';
import type { useSourceSeries } from '@/lib/visibility/use-source-analysis';
import { Notice, readErrorProps } from '@/components/ui/notice';
import { StateBlock } from '@/components/ui/state-block';
import { Text } from '@/components/ui/typography';
import { Section, SectionContent, SectionHeader, SectionTitle } from '@/components/ui/section';

export function UsageCard({
  dimension,
  query,
  heading,
}: Readonly<{
  dimension: 'domain' | 'url';
  query: ReturnType<typeof useSourceSeries>;
  heading?: string;
}>) {
  const urls = dimension === 'url';
  const title = heading ?? (urls ? 'Source usage by URL' : 'Source usage by domain');
  return (
    <Section>
      <BusyRung active={query.isFetching} label="Updating usage" />
      <SectionHeader>
        <SectionTitle>{title}</SectionTitle>
      </SectionHeader>
      <SectionContent>
        <ChartFrame height={query.data?.buckets.length === 1 ? undefined : 'lg'}>
          <UsagePlot query={query} label={title} />
        </ChartFrame>
        {unknownShares(query.data) ? (
          <Text as="p" variant="caption">
            Your own source and the share of sources not drawn: unknown
          </Text>
        ) : null}
      </SectionContent>
    </Section>
  );
}

const percentTick = (value: number) => `${Math.round(value)}%`;
const percentLabel = (value: number) => percentText(value / 100);

function UsagePlot({
  query,
  label,
}: Readonly<{ query: ReturnType<typeof useSourceSeries>; label: string }>) {
  if (isUnread(query)) {
    return (
      <Notice
        kind="read"
        {...readErrorProps(query)}
        title="Couldn't load source usage"
        fallback="The request failed or timed out."
      />
    );
  }
  if (query.isPending) return <ShapeSkeleton label="Loading" shape={{ kind: 'chart' }} />;
  const [first, ...rest] = toChartSeries(query.data);
  if (!first) {
    return (
      <ChartFrame centred>
        <StaleNotice read={query} subject="source usage" />
        <StateBlock kind="empty" inline message="No sources were used in this period." />
      </ChartFrame>
    );
  }
  const series: TrendSeries[] = rest.map(({ key, values }) => ({
    label: key,
    mark: <SourceMark source={key} />,
    values,
  }));
  const other = otherValues(query.data);
  if (other) series.push({ label: 'Other', values: other, other: true });
  return (
    <>
      <StaleNotice read={query} subject="source usage" />
      <AreaChart
        label={label}
        name={first.key}
        mark={<SourceMark source={first.key} />}
        data={(query.data?.buckets ?? []).map((bucket, index) => ({
          label: bucketLabel(bucket),
          value: first.values[index] ?? null,
          timestamp: Date.parse(bucket),
        }))}
        series={series}
        you={first.owned}
        yMin={0}
        yMax={seriesCeiling([first.values, ...series.map((line) => line.values)])}
        yFormat={percentTick}
        format={percentLabel}
      />
    </>
  );
}

function SourceMark({ source }: Readonly<{ source: string }>) {
  const host = source.includes('/') ? hostOf(source) : source;
  return (
    <BrandMark
      name={host ?? source}
      websiteUrl={host ? `https://${host}` : null}
      placement="inline"
      entity="site"
    />
  );
}

type TypeSlice = ReturnType<typeof typeSlices>[number];

const OTHER_TYPES = new Set(['other_third_party', 'unresolved']);

function typeSegments(slices: readonly TypeSlice[]): Part[] {
  const own = slices.filter((slice) => slice.key === 'brand_owned');
  const ranked = slices
    .filter((slice) => slice.key !== 'brand_owned' && !OTHER_TYPES.has(slice.key))
    .sort((left, right) => right.value - left.value);
  const named = [...own, ...ranked];
  const others = slices.filter((slice) => OTHER_TYPES.has(slice.key));
  const room = others.length ? 3 : 4;
  const kept = named.length > room ? named.slice(0, 3) : named;
  const folded = [...named.slice(kept.length), ...others];
  const parts: Part[] = kept.map((slice) => ({
    label: slice.label,
    value: slice.value,
    you: slice.key === 'brand_owned',
  }));
  if (!folded.length) return parts;
  const value = folded.reduce((sum, slice) => sum + slice.value, 0);
  const holds = folded
    .map((slice) => `${slice.label}\u00a0${formatCount(slice.value)}`)
    .join('\u00a0· ');
  return [
    ...parts,
    {
      label: 'Other',
      value,
      other: true,
      detail: folded.some((slice) => slice.label !== 'Other') ? holds : undefined,
    },
  ];
}

type ReadState = Pick<
  UseQueryResult<unknown>,
  'data' | 'error' | 'isError' | 'isFetching' | 'isPending' | 'refetch'
>;

export function TypesCard({
  slices,
  total,
  query,
}: Readonly<{
  slices: ReturnType<typeof typeSlices>;
  total: number;
  query: ReadState;
}>) {
  return (
    <Section>
      <BusyRung active={query.isFetching} label="Updating source types" />
      <SectionHeader>
        <SectionTitle>Source types</SectionTitle>
      </SectionHeader>
      <SectionContent>
        <ChartFrame height="md">
          <TypesMix slices={slices} total={total} query={query} />
        </ChartFrame>
      </SectionContent>
    </Section>
  );
}

function TypesMix({
  slices,
  total,
  query,
}: Readonly<{
  slices: ReturnType<typeof typeSlices>;
  total: number;
  query: ReadState;
}>) {
  if (isUnread(query)) {
    return (
      <Notice
        kind="read"
        {...readErrorProps(query)}
        title="Couldn't load source types"
        fallback="The request failed or timed out."
      />
    );
  }
  if (query.isPending) return <ShapeSkeleton label="Loading" shape={{ kind: 'chart' }} />;
  if (!slices.length && total <= 0) {
    return (
      <ChartFrame centred>
        <StaleNotice read={query} subject="source types" />
        <StateBlock kind="empty" inline message="No citations in this selection." />
      </ChartFrame>
    );
  }
  return (
    <>
      <StaleNotice read={query} subject="source types" />
      <PartDonut
        parts={typeSegments(slices)}
        total={total}
        totalLabel="citations"
        remainderLabel="Unclassified"
        label="Source types"
      />
    </>
  );
}

function bucketLabel(value: string): string {
  return formatDisplayShortDate(value, 'UTC');
}
