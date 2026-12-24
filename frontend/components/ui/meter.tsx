import type { ReactNode } from 'react';
import { useId } from 'react';

import { Absence } from '@/components/ui/absence';
import { ProportionFill, proportion } from '@/components/ui/proportion-fill';
import { availabilityLabel, formatPercent } from '@/lib/format';
import { cn } from '@/lib/utils';
import { textRoleClass } from '@/components/ui/text-role';

export type MeterTone = 'accent' | 'warning' | 'negative';

const METER_FILL = {
  accent: 'bg-data-you',
  warning: 'bg-warning',
  negative: 'bg-negative',
} as const satisfies Record<MeterTone, string>;

const TRACK_SHAPE = {
  meter: 'rounded-mark app:h-2 h-1.5 w-full site:bg-rule',
  cell: 'rounded-mark h-2 w-30',
  bar: 'rounded-mark h-2',
  score: 'rounded-mark h-2 min-w-24',
  progress: 'rounded-full h-1.5 app:h-1 app:rounded-none app:bg-progress-track',
} as const;

type TrackSemantics =
  | Readonly<{ kind: 'meter'; labelledBy?: string; label?: string; valueText: string }>
  | Readonly<{ kind: 'decorative' }>;

export function MeterTrack({
  value,
  max,
  fill,
  shape,
  semantics,
  toneName,
}: Readonly<{
  value: number | null;
  max: number;
  fill: string;
  shape: keyof typeof TRACK_SHAPE;
  semantics: TrackSemantics;
  toneName?: string;
}>) {
  const bar = (
    <ProportionFill
      value={value}
      of={max}
      tone={fill}
      shape={shape === 'progress' ? 'slide' : 'scale'}
    />
  );
  const track = cn('bg-well block overflow-hidden', TRACK_SHAPE[shape]);
  if (semantics.kind === 'decorative')
    return (
      <span aria-hidden className={track}>
        {bar}
      </span>
    );
  return (
    <div // NOSONAR
      // oxlint-disable-next-line jsx-a11y/prefer-tag-over-role
      role="meter"
      aria-labelledby={semantics.labelledBy}
      aria-label={semantics.labelledBy ? undefined : semantics.label}
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={value === null ? undefined : Math.min(max, Math.max(0, value))}
      aria-valuetext={semantics.valueText}
      data-meter-tone={toneName}
      className={track}
    >
      {bar}
    </div>
  );
}

function MeterLabelRow({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <div className="site:flex-nowrap flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
      {children}
    </div>
  );
}

const METER_MAX = 100;

export function Meter({
  label,
  value,
  valueLabel,
}: Readonly<{
  label: string;
  value: number | null;
  max?: number;
  /** The shown and spoken value, e.g. "124 of 500 prompts"; defaults to "N / max". */
  valueLabel?: string;
}>) {
  const labelId = useId();
  const shown =
    valueLabel ?? (value === null ? availabilityLabel('not_measured') : `${value} / ${METER_MAX}`);
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <MeterLabelRow>
        <span id={labelId} className={cn(textRoleClass('plain'), 'site:min-w-0 site:break-words')}>
          {label}
        </span>
        <span className={cn(textRoleClass('description'), 'whitespace-nowrap tabular-nums')}>
          {valueLabel === undefined && value === null ? <Absence state="not_measured" /> : shown}
        </span>
      </MeterLabelRow>
      <MeterTrack
        value={value}
        max={METER_MAX}
        fill={METER_FILL.accent}
        shape="meter"
        semantics={{ kind: 'meter', labelledBy: labelId, valueText: shown }}
      />
    </div>
  );
}

export function CellMeter({
  label,
  value,
  max,
  valueText,
  tone,
}: Readonly<{ label: string; value: number; max: number; valueText: string; tone: MeterTone }>) {
  return (
    <MeterTrack
      value={value}
      max={max}
      fill={METER_FILL[tone]}
      shape="cell"
      semantics={{ kind: 'meter', label, valueText }}
      toneName={tone}
    />
  );
}

export function MeterFigure({
  figure,
  figures,
  ...meter
}: Readonly<{
  label: string;
  value: number;
  max: number;
  figure: string;
  figures: readonly string[];
  tone: MeterTone;
}>) {
  const widest = Math.max(...figures.map((text) => text.length));
  return (
    <span className="flex items-center justify-end gap-2">
      <CellMeter {...meter} valueText={figure} />
      <span
        className="min-w-(--figure-width) shrink-0 text-right tabular-nums"
        style={{ '--figure-width': `${widest}ch` }}
      >
        {figure}
      </span>
    </span>
  );
}

const ROW_FILL = { neutral: 'bg-data-other', accent: 'bg-data-you' } as const;

export function MeterRow({
  name,
  figure,
  value,
  label,
  tone,
  wide = false,
}: Readonly<{
  name: ReactNode;
  figure: ReactNode;
  value: number | null;
  label: string;
  tone: keyof typeof ROW_FILL;
  wide?: boolean;
}>) {
  const percent = proportion({ value, of: METER_MAX });
  return (
    <div
      className={cn(
        'grid items-center gap-3',
        wide
          ? 'phone:grid-cols-[minmax(0,1.4fr)_minmax(4.5rem,1fr)_3rem] grid-cols-[minmax(0,12rem)_minmax(0,1fr)_4rem]'
          : 'grid-cols-[4.5rem_minmax(0,1fr)_auto]',
      )}
    >
      <span
        className={wide ? cn(textRoleClass('plain'), 'min-w-0 truncate') : textRoleClass('caption')}
      >
        {name}
      </span>
      <MeterTrack
        value={value}
        max={METER_MAX}
        fill={ROW_FILL[tone]}
        shape="meter"
        semantics={{
          kind: 'meter',
          label,
          valueText:
            percent === null ? availabilityLabel('not_measured') : formatPercent(percent / 100),
        }}
      />
      <span className={cn(textRoleClass('plain'), 'text-right tabular-nums')}>{figure}</span>
    </div>
  );
}
