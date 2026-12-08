import { AreaChart } from '@/components/ui/area-chart';
import type { TrendPoint } from '@/components/ui/series-data';
import type { ReadyWebAnalyticsReport, WebAnalyticsSeries } from '@/lib/api/web-analytics';
import { formatCount, formatShortDate } from '@/lib/format';
import { isoDayTimestamp } from '@/lib/iso-day';

export const MAX_CHART_LINES = 4;

export type TrendMetric = 'visitors' | 'visits' | 'views';

export const TREND_METRICS = [
  { value: 'visitors', label: 'Visitors' },
  { value: 'visits', label: 'Visits' },
  { value: 'views', label: 'Page views' },
] as const satisfies readonly { value: TrendMetric; label: string }[];

function measuredSpan(lines: readonly (readonly (number | null)[])[]) {
  const measured = (index: number) => lines.some((line) => (line[index] ?? null) !== null);
  const length = Math.max(0, ...lines.map((line) => line.length));
  const indexes = Array.from({ length }, (_, index) => index).filter(measured);
  return { start: indexes[0] ?? 0, end: (indexes.at(-1) ?? -1) + 1 };
}

function points(
  trend: ReadyWebAnalyticsReport['trend'],
  values: readonly (number | null)[],
): TrendPoint[] {
  return trend.map((point, index) => ({
    label: formatShortDate(point.date),
    value: values[index] ?? null,
    timestamp: isoDayTimestamp(point.date),
  }));
}

export function MetricTrend({
  report,
  metric,
}: Readonly<{ report: ReadyWebAnalyticsReport; metric: TrendMetric }>) {
  const label = TREND_METRICS.find((option) => option.value === metric)?.label ?? metric;
  const values = report.trend.map((point) => point[metric]);
  const { start, end } = measuredSpan([values]);
  return (
    <AreaChart
      label={label}
      data={points(report.trend.slice(start, end), values.slice(start, end))}
      format={formatCount}
      you={false}
      legend={false}
      empty="Google Analytics 4 has no data for this period yet"
    />
  );
}

export function SeriesTrend({
  report,
  series,
  label,
}: Readonly<{
  report: ReadyWebAnalyticsReport;
  series: readonly WebAnalyticsSeries[];
  label: string;
}>) {
  const [first, ...rest] = series.slice(0, MAX_CHART_LINES);
  if (!first)
    return <AreaChart label={label} data={[]} you={false} empty="Pick a row below to chart it" />;
  const { start, end } = measuredSpan([first, ...rest].map((line) => line.visits));
  return (
    <AreaChart
      label={label}
      name={first.label}
      data={points(report.trend.slice(start, end), first.visits.slice(start, end))}
      series={rest.map((line) => ({
        label: line.label,
        identity: line.key,
        values: line.visits.slice(start, end),
      }))}
      format={formatCount}
      you={false}
    />
  );
}
