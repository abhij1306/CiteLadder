import {
  CartesianGrid,
  Line,
  LineChart as RechartsLineChart,
  ReferenceLine,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

import { CHART_HEIGHT_PX, chartTicks, useChartWidth } from '@/components/ui/chart';
import {
  CHART_AXIS,
  CHART_MARKER,
  CHART_PLOT_TOP,
  CHART_RULE_DASH,
  SERIES_WEIGHT,
} from '@/components/ui/chart-geometry';
import type { Formatted } from '@/lib/format';
import {
  AXIS_PROPS,
  ChartText,
  HORIZONTAL_GRID,
  LINE_CURSOR,
  LineTooltipCard,
} from '@/components/ui/chart-tooltip';

export type LineChartSeries = Readonly<{
  key: string;
  label: string;
  color: string;
  values: readonly (number | null)[];
  comparison: Readonly<{
    values: readonly (number | null)[];
    name: (index: number) => string;
  }> | null;
  reversed: boolean;
  tick: (value: number) => string;
  format: (value: number | null) => Formatted;
}>;

export type LineChartMark = Readonly<{ key: string; x: number }>;

type AxisPlacement = 'left' | 'right' | 'hidden';

export function axisPlacement(index: number, count: number): AxisPlacement {
  if (count > 2) return 'hidden';
  return index === 0 ? 'left' : 'right';
}

const COMPARISON = '-comparison';

const RULE_STROKE = { grid: 'var(--color-rule)', mark: 'var(--color-mark-ink)' } as const;

const seriesLength = (entry: LineChartSeries) =>
  Math.max(entry.values.length, entry.comparison?.values.length ?? 0);

function spreadTicks(length: number, width: number): number[] {
  const wanted = Math.max(2, Math.floor(width / CHART_AXIS.tickSpacing));
  if (length <= wanted) return Array.from({ length }, (_, index) => index);
  const step = (length - 1) / (wanted - 1);
  return Array.from({ length: wanted }, (_, index) => Math.round(index * step));
}

function axisWidth(labels: readonly string[]): number {
  return (
    Math.max(...labels.map((label) => label.length), 1) * CHART_AXIS.charWidth + CHART_AXIS.padding
  );
}

function edgeAnchor(value: number, ticks: readonly number[]): 'start' | 'middle' | 'end' {
  if (value === ticks[0]) return 'start';
  if (value === ticks.at(-1)) return 'end';
  return 'middle';
}

export function LineChart({
  label,
  series,
  axisLabels,
  title,
  marks,
}: Readonly<{
  label: string;
  series: readonly LineChartSeries[];
  axisLabels: readonly (string | undefined)[];
  title: (index: number) => string;
  marks: readonly LineChartMark[];
}>) {
  const [ref, width] = useChartWidth<HTMLDivElement>();
  const height = CHART_HEIGHT_PX.lg;
  const [anchor] = series;
  const captioned = series.length <= 2;
  const length = Math.max(...series.map(seriesLength));
  const xTicks = spreadTicks(length, width);
  const rows = Array.from({ length }, (_, x) =>
    Object.fromEntries([
      ['x', x],
      ...series.flatMap((entry) => [
        [entry.key, entry.values[x] ?? null],
        [`${entry.key}${COMPARISON}`, entry.comparison?.values[x] ?? null],
      ]),
    ]),
  );
  return (
    <div
      ref={ref}
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role
      role="group"
      aria-label={label}
      data-chart-plot=""
      className="w-full"
    >
      <RechartsLineChart
        width={width}
        height={height}
        data={rows}
        margin={{
          top: captioned ? CHART_PLOT_TOP.captioned : CHART_PLOT_TOP.bare,
          right: 0,
          bottom: 0,
          left: 0,
        }}
      >
        {anchor && captioned ? (
          <CartesianGrid {...HORIZONTAL_GRID} stroke={RULE_STROKE.grid} yAxisId={anchor.key} />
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
        {series.map((entry, index) => {
          const placement = axisPlacement(index, series.length);
          const values = [...entry.values, ...(entry.comparison?.values ?? [])].filter(
            (value) => value !== null,
          );
          const ticks = chartTicks(0, Math.max(0, ...values), 4);
          return (
            <YAxis
              key={entry.key}
              {...AXIS_PROPS}
              yAxisId={entry.key}
              hide={placement === 'hidden'}
              orientation={placement === 'right' ? 'right' : 'left'}
              width={axisWidth(ticks.map(entry.tick))}
              tickMargin={CHART_AXIS.tickGap}
              ticks={ticks}
              domain={[ticks[0] ?? 0, ticks.at(-1) ?? 1]}
              reversed={entry.reversed}
              label={
                placement === 'hidden'
                  ? undefined
                  : { content: <AxisCaption side={placement} caption={entry.label} /> }
              }
              tickFormatter={entry.tick}
            />
          );
        })}
        {anchor
          ? marks.map(({ key, x }) => (
              <ReferenceLine
                key={key}
                x={x}
                yAxisId={anchor.key}
                stroke={RULE_STROKE.mark}
                strokeDasharray={CHART_RULE_DASH.event}
              />
            ))
          : null}
        <Tooltip
          cursor={LINE_CURSOR}
          isAnimationActive={false}
          content={<LineTipContent series={series} title={title} />}
        />
        {series.flatMap((entry) => [
          entry.comparison ? (
            <Line
              key={`${entry.key}${COMPARISON}`}
              yAxisId={entry.key}
              dataKey={`${entry.key}${COMPARISON}`}
              name={`${entry.label} (comparison)`}
              type="linear"
              stroke={entry.color}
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
            stroke={entry.color}
            strokeWidth={SERIES_WEIGHT.you}
            dot={false}
            activeDot={{ r: CHART_MARKER.active, strokeWidth: 0, fill: entry.color }}
            isAnimationActive={false}
          />,
        ])}
      </RechartsLineChart>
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
    <ChartText
      x={x}
      y={y}
      dy={CHART_AXIS.labelDrop}
      textAnchor={edgeAnchor(payload.value, edgeTicks)}
    >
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
      y={(viewBox.y ?? 0) - CHART_AXIS.captionRise}
      textAnchor={side === 'left' ? 'start' : 'end'}
    >
      {caption}
    </ChartText>
  );
}

function LineTipContent({
  active,
  payload,
  series,
  title,
}: Readonly<{
  active?: boolean;
  payload?: readonly { payload?: { x?: unknown } }[];
  series: readonly LineChartSeries[];
  title: (index: number) => string;
}>) {
  const x = payload?.[0]?.payload?.x;
  return active && typeof x === 'number' ? (
    <LineTip series={series} title={title} index={x} />
  ) : null;
}

function LineTip({
  series,
  title,
  index,
}: Readonly<{
  series: readonly LineChartSeries[];
  title: (index: number) => string;
  index: number;
}>) {
  const rows = series.flatMap((entry) => [
    {
      key: entry.key,
      name: entry.label,
      color: entry.color,
      dashed: false,
      value: entry.format(entry.values[index] ?? null),
    },
    ...(entry.comparison
      ? [
          {
            key: `${entry.key}${COMPARISON}`,
            name: `${entry.label} · ${entry.comparison.name(index)}`,
            color: entry.color,
            dashed: true,
            value: entry.format(entry.comparison.values[index] ?? null),
          },
        ]
      : []),
  ]);
  return <LineTooltipCard title={title(index)} rows={rows} />;
}
