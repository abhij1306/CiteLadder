import { CartesianGrid, Line, LineChart, ReferenceLine, Tooltip, XAxis, YAxis } from 'recharts';

import { CHART_HEIGHT_PX, chartTicks, useChartWidth } from '@/components/ui/chart';
import { ChartFrame } from '@/components/ui/chart-frame';
import { CHART_MARKER, CHART_RULE_DASH, SERIES_WEIGHT } from '@/components/ui/chart-geometry';
import { AXIS_PROPS, ChartText, LINE_CURSOR, LineTooltipCard } from '@/components/ui/chart-tooltip';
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

type AxisPlacement = 'left' | 'right' | 'hidden';

export function axisPlacement(index: number, count: number): AxisPlacement {
  if (count > 2) return 'hidden';
  return index === 0 ? 'left' : 'right';
}

const TICK_SPACING_PX = 110;
const COMPARISON = '-comparison';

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

function spreadTicks(length: number, width: number): number[] {
  const wanted = Math.max(2, Math.floor(width / TICK_SPACING_PX));
  if (length <= wanted) return Array.from({ length }, (_, index) => index);
  const step = (length - 1) / (wanted - 1);
  return Array.from({ length: wanted }, (_, index) => Math.round(index * step));
}

const AXIS_CHAR_PX = 7;

function axisWidth(labels: readonly string[]): number {
  return Math.max(...labels.map((label) => label.length), 1) * AXIS_CHAR_PX + 14;
}

function edgeAnchor(value: number, ticks: readonly number[]): 'start' | 'middle' | 'end' {
  if (value === ticks[0]) return 'start';
  if (value === ticks.at(-1)) return 'end';
  return 'middle';
}

function tooltipDate(date: string | null | undefined, index: number): string {
  if (!date) return `Day ${index + 1}`;
  return formatWeekdayDate({ isoDay: date, weekday: 'long' });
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
      <MetricPlot plotted={plotted} notes={placed} />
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

function MetricPlot({
  plotted,
  notes,
}: Readonly<{ plotted: readonly ChartSeries[]; notes: readonly PlacedNote[] }>) {
  const [ref, width] = useChartWidth<HTMLDivElement>();
  const height = CHART_HEIGHT_PX.lg;
  const [anchor] = plotted;
  const length = Math.max(...plotted.map(positionCount));
  const xTicks = spreadTicks(length, width);
  const axisLabels = anchor ? chartPoints(anchor).map((point) => point.axisLabel) : [];
  const rows = Array.from({ length }, (_, x) =>
    Object.fromEntries([
      ['x', x],
      ...plotted.flatMap((entry) => [
        [entry.key, entry.selected[x]?.value ?? null],
        [`${entry.key}${COMPARISON}`, entry.comparison?.[x]?.value ?? null],
      ]),
    ]),
  );
  return (
    <div
      ref={ref}
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role
      role="group"
      aria-label={`${plotted.map((entry) => entry.label).join(', ')} by day`}
      className="w-full"
    >
      <LineChart
        width={width}
        height={height}
        data={rows}
        margin={{ top: plotted.length <= 2 ? 28 : 8, right: 0, bottom: 0, left: 0 }}
      >
        {anchor && plotted.length <= 2 ? (
          <CartesianGrid vertical={false} stroke="var(--color-rule)" yAxisId={anchor.key} />
        ) : null}
        <XAxis
          {...AXIS_PROPS}
          dataKey="x"
          type="number"
          domain={[0, Math.max(1, length - 1)]}
          ticks={xTicks}
          interval={0}
          tick={<DayTick edgeTicks={xTicks} dayLabels={axisLabels} />}
        />
        {plotted.map((entry, index) => {
          const placement = axisPlacement(index, plotted.length);
          const values = [
            ...entry.selected.map((point) => point.value),
            ...comparisonValues(entry),
          ].filter((value) => value !== null);
          const ticks = chartTicks(0, Math.max(0, ...values), 4);
          return (
            <YAxis
              key={entry.key}
              {...AXIS_PROPS}
              yAxisId={entry.key}
              hide={placement === 'hidden'}
              orientation={placement === 'right' ? 'right' : 'left'}
              width={axisWidth(ticks.map((tick) => formatAxisTick(entry.key, tick)))}
              tickMargin={4}
              ticks={ticks}
              domain={[ticks[0] ?? 0, ticks.at(-1) ?? 1]}
              reversed={entry.key === 'position'}
              label={
                placement === 'hidden'
                  ? undefined
                  : { content: <AxisCaption side={placement} caption={entry.label} /> }
              }
              tickFormatter={(value: number) => formatAxisTick(entry.key, value)}
            />
          );
        })}
        {anchor
          ? notes.map(({ x, note }) => (
              <ReferenceLine
                key={note.key}
                x={x}
                yAxisId={anchor.key}
                stroke="var(--color-mark-ink)"
                strokeDasharray={CHART_RULE_DASH.event}
              />
            ))
          : null}
        <Tooltip
          cursor={LINE_CURSOR}
          isAnimationActive={false}
          content={<MetricTipContent plotted={plotted} />}
        />
        {plotted.flatMap((entry) => [
          entry.comparison ? (
            <Line
              key={`${entry.key}${COMPARISON}`}
              yAxisId={entry.key}
              dataKey={`${entry.key}${COMPARISON}`}
              name={`${entry.label} (comparison)`}
              type="linear"
              stroke={METRIC_COLOR[entry.key]}
              strokeWidth={SERIES_WEIGHT.series}
              strokeDasharray={CHART_RULE_DASH.comparison}
              dot={false}
              activeDot={false}
              isAnimationActive={false}
            />
          ) : null,
          <Line
            key={entry.key}
            yAxisId={entry.key}
            dataKey={entry.key}
            name={entry.label}
            type="linear"
            stroke={METRIC_COLOR[entry.key]}
            strokeWidth={SERIES_WEIGHT.you}
            dot={false}
            activeDot={{ r: CHART_MARKER.active, strokeWidth: 0, fill: METRIC_COLOR[entry.key] }}
            isAnimationActive={false}
          />,
        ])}
      </LineChart>
    </div>
  );
}

function DayTick({
  x,
  y,
  payload,
  edgeTicks,
  dayLabels,
}: Readonly<{
  x?: number;
  y?: number;
  payload?: { value: number };
  edgeTicks: readonly number[];
  dayLabels: readonly (string | undefined)[];
}>) {
  if (!payload) return null;
  return (
    <ChartText x={x} y={y} dy={12} textAnchor={edgeAnchor(payload.value, edgeTicks)}>
      {dayLabels[payload.value] ?? ''}
    </ChartText>
  );
}

function AxisCaption({
  viewBox,
  side,
  caption,
}: Readonly<{
  viewBox?: { x?: number; y?: number; width?: number };
  side: Exclude<AxisPlacement, 'hidden'>;
  caption: string;
}>) {
  if (!viewBox || !('width' in viewBox)) return null;
  return (
    <ChartText
      x={side === 'left' ? viewBox.x : (viewBox.x ?? 0) + (viewBox.width ?? 0)}
      y={(viewBox.y ?? 0) - 14}
      textAnchor={side === 'left' ? 'start' : 'end'}
    >
      {caption}
    </ChartText>
  );
}

function MetricTipContent({
  active,
  payload,
  plotted,
}: Readonly<{
  active?: boolean;
  payload?: readonly { payload?: { x?: unknown } }[];
  plotted: readonly ChartSeries[];
}>) {
  const x = payload?.[0]?.payload?.x;
  return active && typeof x === 'number' ? <MetricTip plotted={plotted} index={x} /> : null;
}

function MetricTip({
  plotted,
  index,
}: Readonly<{ plotted: readonly ChartSeries[]; index: number }>) {
  const [anchor] = plotted;
  const rows = plotted.flatMap((entry) => [
    {
      key: entry.key,
      name: entry.label,
      color: METRIC_COLOR[entry.key],
      dashed: false,
      value: formatMetric(entry.key, entry.selected[index]?.value ?? null),
    },
    ...(entry.comparison
      ? [
          {
            key: `${entry.key}${COMPARISON}`,
            name: `${entry.label} · ${tooltipDate(entry.comparison[index]?.date, index)}`,
            color: METRIC_COLOR[entry.key],
            dashed: true,
            value: formatMetric(entry.key, entry.comparison[index]?.value ?? null),
          },
        ]
      : []),
  ]);
  return <LineTooltipCard title={tooltipDate(anchor?.selected[index]?.date, index)} rows={rows} />;
}
