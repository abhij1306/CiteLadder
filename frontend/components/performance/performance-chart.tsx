import { ChartFrame } from '@/components/ui/chart-frame';
import { LineChart, type LineChartSeries } from '@/components/ui/line-chart';
import { METRIC_COLOR } from '@/components/ui/metric-tiles';
import {
  SeriesTable,
  shownWith,
  type TrendEvent,
  type TrendPoint,
} from '@/components/ui/series-data';
import { EventLegend } from '@/components/ui/series-palette';
import { useTrendNotes } from '@/components/ui/trend-notes-context';
import { StateBlock } from '@/components/ui/state-block';
import { formatShortDate, formatWindowDate, pluralCount } from '@/lib/format';
import { formatWeekdayDate, isoDayTimestamp } from '@/lib/iso-day';
import {
  formatAxisTick,
  formatMetric,
  type PerformanceChartPoint,
  type PerformanceMetricKey,
} from '@/lib/performance/performance';

export type ChartSeries = {
  key: PerformanceMetricKey;
  label: string;
  selected: PerformanceChartPoint[];
  comparison: PerformanceChartPoint[] | null;
};

function positionCount(series: ChartSeries): number {
  return Math.max(series.selected.length, series.comparison?.length ?? 0);
}

function comparisonValues(series: ChartSeries): (number | null)[] {
  return Array.from(
    { length: positionCount(series) },
    (_, index) => series.comparison?.[index]?.value ?? null,
  );
}

function chartPoints(series: ChartSeries): TrendPoint[] {
  return Array.from({ length: positionCount(series) }, (_, index) => {
    const date = series.selected[index]?.date ?? null;
    const peer = series.comparison?.[index]?.date ?? null;
    const day = date ? formatWindowDate(date) : `Day ${index + 1}`;
    return {
      label: peer ? `${day} · vs ${formatWindowDate(peer)}` : day,
      axisLabel: date ? formatShortDate(date) : `Day ${index + 1}`,
      value: series.selected[index]?.value ?? null,
    };
  });
}

type PlacedNote = Readonly<{ x: number; note: TrendEvent }>;

function notesOnDays(series: ChartSeries, notes: readonly TrendEvent[]): PlacedNote[] {
  const days = new Map(
    series.selected.flatMap((point, index) =>
      point.date ? [[isoDayTimestamp(point.date), index] as const] : [],
    ),
  );
  return notes.flatMap((note) => {
    const x = days.get(note.timestamp);
    return x === undefined ? [] : [{ x, note }];
  });
}

function tableLabel(series: ChartSeries): string {
  const comparing = series.comparison !== null ? ', with comparison period' : '';
  return `${series.label} over ${pluralCount(positionCount(series), 'day')}${comparing}`;
}

function tooltipDate(date: string | null | undefined, index: number): string {
  if (!date) return `Day ${index + 1}`;
  return formatWeekdayDate({ isoDay: date, weekday: 'long' });
}

function lineSeries(series: ChartSeries): LineChartSeries {
  const { comparison } = series;
  return {
    key: series.key,
    label: series.label,
    color: METRIC_COLOR[series.key],
    values: series.selected.map((point) => point.value),
    comparison: comparison
      ? {
          values: comparisonValues(series),
          name: (index) => tooltipDate(comparison[index]?.date, index),
        }
      : null,
    reversed: series.key === 'position',
    tick: (value) => formatAxisTick(series.key, value),
    format: (value) => formatMetric(series.key, value),
  };
}

export function PerformanceChart({ series }: Readonly<{ series: readonly ChartSeries[] }>) {
  const plotted = series.filter((entry) => entry.selected.length > 0);
  const notes = useTrendNotes();
  const [anchor] = plotted;
  const placed = anchor ? notesOnDays(anchor, notes) : [];
  if (!series.length)
    return <StateBlock kind="empty" inline message="Select a figure above to chart it." />;
  if (!plotted.length)
    return <StateBlock kind="empty" inline message="No measured days in the selected range." />;
  return (
    <ChartFrame height="lg">
      <LineChart
        label={`${plotted.map((entry) => entry.label).join(', ')} by day`}
        series={plotted.map(lineSeries)}
        axisLabels={anchor ? chartPoints(anchor).map((point) => point.axisLabel) : []}
        title={(index) => tooltipDate(anchor?.selected[index]?.date, index)}
        marks={placed.map(({ x, note }) => ({ key: note.key, x }))}
      />
      <EventLegend events={placed.map((entry) => entry.note)} shown />
      {plotted.map((entry) => {
        const points = chartPoints(entry);
        return (
          <SeriesTable
            key={entry.key}
            label={tableLabel(entry)}
            data={points}
            lines={[
              { name: entry.label, values: points.map((point) => point.value) },
              ...(entry.comparison
                ? [{ name: `${entry.label} (comparison)`, values: comparisonValues(entry) }]
                : []),
            ]}
            shown={shownWith((value) => formatMetric(entry.key, value))}
            eventLabels={placed.map((entry) => entry.note.label)}
          />
        );
      })}
    </ChartFrame>
  );
}
