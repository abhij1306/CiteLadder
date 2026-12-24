import type { ReactNode } from 'react';

import type { MarkerShape, SeriesTone } from '@/components/ui/series-palette';
import { printed } from '@/components/ui/absence';
import {
  CHART_MARKER,
  CHART_OUTLINE,
  CHART_RULE_DASH,
  CHART_TEXT_SIZE,
} from '@/components/ui/chart-geometry';
import { POP_FACE } from '@/components/ui/slip';

import { SeriesName } from '@/components/ui/chart-frame';
import type { Formatted } from '@/lib/format';
import { cn } from '@/lib/utils';
import { textRoleClass } from '@/components/ui/text-role';

export const seriesColor = (tone: SeriesTone) => `var(--color-data-${tone})`;

const CHART_TICK_TEXT = { fill: 'var(--text-color-ink-2)', fontSize: CHART_TEXT_SIZE } as const;

export function ChartText({
  x,
  y,
  dy,
  textAnchor,
  children,
}: Readonly<{
  x?: number;
  y?: number;
  dy?: number;
  textAnchor: 'start' | 'middle' | 'end';
  children: ReactNode;
}>) {
  return (
    <text
      x={x}
      y={y}
      dy={dy}
      textAnchor={textAnchor}
      fill={CHART_TICK_TEXT.fill}
      fontSize={CHART_TICK_TEXT.fontSize}
    >
      {children}
    </text>
  );
}

export const AXIS_PROPS = {
  axisLine: false,
  tickLine: false,
  tickMargin: 8,
  tick: CHART_TICK_TEXT,
} as const;

const NO_LINES = (): number[] => [];

export const HORIZONTAL_GRID = {
  vertical: false,
  verticalCoordinatesGenerator: NO_LINES,
} as const;

export const GRID_PROPS = {
  ...HORIZONTAL_GRID,
  strokeDasharray: CHART_RULE_DASH.grid,
  stroke: 'var(--color-rule)',
} as const;

export const LINE_CURSOR = {
  stroke: 'var(--color-control-line)',
  strokeDasharray: CHART_RULE_DASH.cursor,
};

function SeriesIndicator({ color, shape }: Readonly<{ color: string; shape?: MarkerShape }>) {
  return (
    <svg aria-hidden viewBox="-5 -5 10 10" className="size-2 shrink-0 overflow-visible">
      <ShapeMark x={0} y={0} r={CHART_MARKER.key} shape={shape ?? 'circle'} color={color} />
    </svg>
  );
}

export function ShapeMark({
  x,
  y,
  r,
  shape,
  color,
  outline = false,
}: Readonly<{
  x: number;
  y: number;
  r: number;
  shape: MarkerShape;
  color: string;
  outline?: boolean;
}>) {
  const paint = {
    fill: color,
    stroke: outline ? 'var(--color-panel)' : 'none',
    strokeWidth: outline ? CHART_OUTLINE : 0,
  };
  switch (shape) {
    case 'square':
      return <rect x={x - r} y={y - r} width={r * 2} height={r * 2} rx={1} {...paint} />;
    case 'diamond':
      return <path d={`M${x} ${y - r}l${r} ${r}-${r} ${r}-${r}-${r}z`} {...paint} />;
    case 'triangle':
      return <path d={`M${x} ${y - r}l${r} ${r * 1.8}h-${r * 2}z`} {...paint} />;
    case 'circle':
      return <circle cx={x} cy={y} r={r} {...paint} />;
    default: {
      const unknown: never = shape;
      return unknown;
    }
  }
}

type TooltipRow = Readonly<{
  name: string;
  color: string;
  value: Formatted;
  shape?: MarkerShape;
  mark?: ReactNode;
}>;

export function ChartTooltipCard({
  title,
  note,
  rows,
}: Readonly<{ title: string; note?: string; rows: readonly TooltipRow[] }>) {
  return (
    <div className={cn(POP_FACE, 'grid min-w-44 gap-2 px-3 py-2')}>
      <p className={cn(textRoleClass('caption-strong'), 'tabular-nums')}>{title}</p>
      {rows.map((row) => (
        <div
          key={row.name}
          className={cn(textRoleClass('caption'), 'flex min-w-0 items-center gap-2')}
        >
          <SeriesIndicator color={row.color} shape={row.shape} />
          {row.mark}
          <span className="text-ink-2 flex min-w-0 flex-1">
            <SeriesName name={row.name} />
          </span>
          <span className="text-ink font-emphasis tabular-nums">{printed(row.value)}</span>
        </div>
      ))}
      {note ? <p className={textRoleClass('caption', 'warning')}>{note}</p> : null}
    </div>
  );
}

type LineTooltipRow = Readonly<{
  key: string;
  name: string;
  color: string;
  dashed: boolean;
  value: Formatted;
}>;

export function LineTooltipCard({
  title,
  rows,
}: Readonly<{ title: string; rows: readonly LineTooltipRow[] }>) {
  return (
    <div className={cn(POP_FACE, 'grid min-w-56 gap-3 px-4 py-3')}>
      <p className="font-emphasis text-ink-2">{title}</p>
      {rows.map((row) => (
        <div
          key={row.key}
          className={cn(textRoleClass('plain'), 'flex min-w-0 items-center gap-3')}
        >
          <span
            aria-hidden
            className={cn(
              'border-(--swatch) w-3 shrink-0 border-t-2',
              row.dashed && 'border-dashed',
            )}
            style={{ '--swatch': row.color }}
          />
          <span className="text-ink-2 flex min-w-0 flex-1">
            <SeriesName name={row.name} />
          </span>
          <span className="text-ink font-emphasis tabular-nums">{printed(row.value)}</span>
        </div>
      ))}
    </div>
  );
}
