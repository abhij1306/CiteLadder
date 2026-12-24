import { useEffect, useState, type ReactNode } from 'react';

import type { ChartHeight } from '@/components/ui/chart';
import { useSkeletonExit } from '@/components/ui/route-enter';
import { Section, SectionBleed, SectionHeader } from '@/components/ui/section';
import { THREAD_OPENING } from '@/components/ui/thread-opening';
import { LOADING_INDICATOR_DELAY_MS } from '@/lib/config/operational';
import { useAfterDelay } from '@/lib/use-after-delay';
import { cn } from '@/lib/utils';
import { textRoleClass } from '@/components/ui/text-role';

const SKELETON_WIDTH = {
  auto: undefined,
  full: 'w-full',
  '4/5': 'w-4/5',
  '3/4': 'w-3/4',
  '7/10': 'w-7/10',
  '3/5': 'w-3/5',
  '1/2': 'w-1/2',
  '9/20': 'w-9/20',
  '2/5': 'w-2/5',
  '3/10': 'w-3/10',
  '1/5': 'w-1/5',
  '3/20': 'w-3/20',
  '8': 'w-8',
  '12': 'w-12',
  '16': 'w-16',
  '24': 'w-24',
  '28': 'w-28',
  '32': 'w-32',
  '48': 'w-48',
  '64': 'w-64',
  '64-phone-band': 'w-64 phone:w-[calc(100vw_-_2*var(--spacing-page-inline))]',
  '20-fit': 'w-20 max-w-full',
  '40-fit': 'w-40 max-w-full',
  '60-fit': 'w-60 max-w-full',
  fill: 'flex-1',
} as const;

export type SkeletonWidth = keyof typeof SKELETON_WIDTH;

const SKELETON_HEIGHT = {
  line: undefined,
  '4': 'h-4',
  '5': 'h-5',
  '6': 'h-6',
  '7': 'h-7',
  '8': 'h-8',
  '10': 'h-10',
  tile: 'h-10 min-h-10',
  control: 'h-control-md',
  'chart-sm': 'h-chart-sm',
  'chart-md': 'h-chart-md',
  'chart-lg': 'h-chart-lg',
} as const;

type SkeletonHeight = keyof typeof SKELETON_HEIGHT;

const SKELETON_SHAPE = {
  mark: undefined,
  control: 'rounded-control',
  card: 'rounded-card',
  round: 'rounded-full',
} as const;

const SKELETON_PLACE = {
  flow: undefined,
  fixed: 'shrink-0',
  center: 'mx-auto',
  end: 'ms-auto',
} as const;

export function SkeletonBlock({
  width = 'auto',
  height = 'line',
  shape = 'mark',
  place = 'flow',
}: Readonly<{
  width?: SkeletonWidth;
  height?: SkeletonHeight;
  shape?: keyof typeof SKELETON_SHAPE;
  place?: keyof typeof SKELETON_PLACE;
}>) {
  return (
    <span
      aria-hidden
      data-skeleton-block=""
      className={cn(
        'skeleton-sweep bg-well rounded-mark block h-3 min-h-3',
        SKELETON_HEIGHT[height],
        SKELETON_WIDTH[width],
        SKELETON_SHAPE[shape],
        SKELETON_PLACE[place],
      )}
    />
  );
}

export function CountPlaceholder() {
  return (
    <span aria-hidden className="bg-well rounded-control phone:w-[2ch] inline-block h-3 w-[3ch]" />
  );
}

export const TEXT_WIDTHS = ['full', '4/5', '3/5'] as const;

type FieldLines = 3 | 4;

export type LoadingShape =
  | Readonly<{
      kind: 'table';
      columns?: number;
      desktopOnly?: number;
      rows?: number;
      toolbar?: boolean;
    }>
  | Readonly<{ kind: 'figures'; count?: number; sub?: true; titled?: true }>
  | Readonly<{ kind: 'chart'; height?: ChartHeight; keyed?: boolean }>
  | Readonly<{ kind: 'facts'; rows?: number; tagRows?: readonly number[] }>
  | Readonly<{ kind: 'list'; rows?: number }>
  | Readonly<{ kind: 'thread' }>
  | Readonly<{ kind: 'group'; rows?: number; fields?: readonly FieldLines[]; foot?: boolean }>
  | Readonly<{ kind: 'brief'; lines?: number }>
  | Readonly<{ kind: 'line'; lines?: number }>;

const CHART_HEIGHT = {
  sm: 'chart-sm',
  md: 'chart-md',
  lg: 'chart-lg',
} as const satisfies Record<ChartHeight, SkeletonHeight>;

export function ShapeSkeleton({ label, shape }: Readonly<{ label: string; shape: LoadingShape }>) {
  return (
    <SkeletonFrame label={label} variant={shape.kind}>
      <ShapeBlocks shape={shape} />
    </SkeletonFrame>
  );
}

export function ShapeBlocks({ shape }: Readonly<{ shape: LoadingShape }>) {
  return (
    <div className="skeleton-sweep grid min-w-0">
      <ShapeBody shape={shape} />
    </div>
  );
}

function ShapeBody({ shape }: Readonly<{ shape: LoadingShape }>) {
  switch (shape.kind) {
    case 'table':
      return (
        <TableBlocks columns={shape.columns} desktopOnly={shape.desktopOnly} rows={shape.rows} />
      );
    case 'figures':
      return <FigureBlocks count={shape.count} sub={shape.sub} />;
    case 'chart':
      return <ChartBlocks height={shape.height} keyed={shape.keyed} />;
    case 'facts':
      return <FactBlocks rows={shape.rows} tagRows={shape.tagRows} />;
    case 'list':
      return <ListBlocks rows={shape.rows} />;
    case 'thread':
      return <ThreadBlocks />;
    case 'group':
    case 'brief':
    case 'line':
      return <TextShapeBody shape={shape} />;
    default: {
      const exhaustive: never = shape;
      return exhaustive;
    }
  }
}

function ChartBlocks({ height, keyed }: Readonly<{ height?: ChartHeight; keyed?: boolean }>) {
  const plot = <SkeletonBlock width="full" height={CHART_HEIGHT[height ?? 'md']} />;
  return keyed ? <KeyedChartBlocks plot={plot} /> : plot;
}

type TextShape = Extract<LoadingShape, { kind: 'group' | 'brief' | 'line' }>;

function TextShapeBody({ shape }: Readonly<{ shape: TextShape }>) {
  switch (shape.kind) {
    case 'group':
      return <GroupBlocks rows={shape.rows} fields={shape.fields} foot={shape.foot} />;
    case 'brief':
      return <BriefBlocks lines={shape.lines} />;
    case 'line':
      return <LineBlocks lines={shape.lines} />;
    default: {
      const exhaustive: never = shape;
      return exhaustive;
    }
  }
}

const range = (count: number) => Array.from({ length: count }, (_, index) => index);

function CaptionLine({ width }: Readonly<{ width: SkeletonWidth }>) {
  return (
    <span className={cn(textRoleClass('caption'), 'flex h-lh items-center')}>
      <SkeletonBlock width={width} />
    </span>
  );
}

function KeyedChartBlocks({ plot }: Readonly<{ plot: ReactNode }>) {
  return (
    <div className="gap-compact grid">
      <div className="flex min-w-0 flex-col gap-4">
        <CaptionLine width="48" />
        {plot}
        <CaptionLine width="3/5" />
      </div>
      <CaptionLine width="2/5" />
    </div>
  );
}

function TitleBlock() {
  return <SkeletonBlock height="4" width="40-fit" />;
}

export function WidgetCardBlocks({ shape }: Readonly<{ shape: LoadingShape }>) {
  return (
    <div className="skeleton-sweep gap-workspace flex h-full flex-col">
      <span className="flex h-6 items-center">
        <TitleBlock />
      </span>
      <ShapeBlocks shape={shape} />
    </div>
  );
}

function FactBlocks({
  rows = 3,
  tagRows = [],
}: Readonly<{ rows?: number; tagRows?: readonly number[] }>) {
  return (
    <span className="grid">
      {range(rows).map((row) => (
        <span key={row} className="flex h-10 items-center gap-4">
          <SkeletonBlock height="4" width="3/10" />
          {tagRows.includes(row) ? (
            <SkeletonBlock height="6" width="16" />
          ) : (
            <SkeletonBlock height="5" width="9/20" />
          )}
        </span>
      ))}
    </span>
  );
}

function ListBlocks({ rows = 3 }: Readonly<{ rows?: number }>) {
  return (
    <span className="grid">
      {range(rows).map((row) => (
        <span key={row} className="flex h-12 items-center gap-3">
          <SkeletonBlock height="8" width="8" place="fixed" />
          <span className="grid min-w-0 flex-1 gap-1">
            <SkeletonBlock height="4" width="1/2" />
            <SkeletonBlock width="3/10" />
          </span>
        </span>
      ))}
    </span>
  );
}

const PHONE_TABLE_COLUMNS = 2;

function TableBlocks({
  columns = 4,
  desktopOnly = 0,
  rows = 5,
}: Readonly<{ columns?: number; desktopOnly?: number; rows?: number }>) {
  const cells = range(Math.max(1, columns));
  return (
    <span className="grid">
      <span className="bg-well rounded-mark h-table-head block" />
      {range(rows).map((row) => (
        <span key={row} className="h-row flex items-center">
          {cells.map((cell) => (
            <span
              key={cell}
              className={cn(
                'px-cell-x min-w-0 flex-1',
                cell >= columns - desktopOnly && 'desktop:block hidden',
                cell >= PHONE_TABLE_COLUMNS && 'phone:hidden',
              )}
            >
              <SkeletonBlock width="3/4" />
            </span>
          ))}
        </span>
      ))}
    </span>
  );
}

function FigureBlocks({ count = 3, sub }: Readonly<{ count?: number; sub?: true }>) {
  return (
    <span data-figure-strip="" className="flex min-w-0">
      {range(count).map((index) => (
        <span key={index} data-figure-cell="" data-sub-line={sub}>
          <span className="flex h-4 items-center">
            <SkeletonBlock width="1/2" />
          </span>
          <span data-figure-value="" className="flex items-center">
            <SkeletonBlock height="5" width="20-fit" />
          </span>
          {sub ? (
            <span className="flex h-4 items-center">
              <SkeletonBlock width="1/2" />
            </span>
          ) : null}
        </span>
      ))}
    </span>
  );
}

function ThreadBlocks() {
  return (
    <span className="gap-card max-w-chat mx-auto grid w-full">
      <SkeletonBlock shape="card" place="end" height="10" width="9/20" />
      <span className="grid gap-2">
        <SkeletonBlock height="4" width="full" />
        <SkeletonBlock height="4" width="7/10" />
      </span>
    </span>
  );
}

function TitleLine() {
  return (
    <span className={cn(textRoleClass('label'), 'skeleton-sweep flex h-lh items-center')}>
      <SkeletonBlock height="4" width="32" />
    </span>
  );
}

function BodyLines({ lines }: Readonly<{ lines: number }>) {
  return range(lines).map((line) => (
    <span key={line} className={cn(textRoleClass('body'), 'flex h-lh items-center')}>
      <SkeletonBlock height="4" width={TEXT_WIDTHS[line % TEXT_WIDTHS.length]} />
    </span>
  ));
}

const FIELD_HEIGHT = {
  3: 'h-[calc(3lh_+_1rem_+_2px)]',
  4: 'h-[calc(4lh_+_1rem_+_2px)]',
} as const satisfies Record<FieldLines, string>;

function GroupBlocks({
  rows = 1,
  fields = [],
  foot = false,
}: Readonly<{ rows?: number; fields?: readonly FieldLines[]; foot?: boolean }>) {
  return (
    <Section>
      <SectionHeader>
        <TitleLine />
      </SectionHeader>
      <SectionBleed rows data-setting-rows="compact">
        {range(rows).map((row) => (
          <div
            key={row}
            data-setting-row=""
            className="skeleton-sweep flex min-h-13 min-w-0 items-center justify-between gap-6"
          >
            <SkeletonBlock height="4" width="1/5" />
            <SkeletonBlock height="4" width="24" />
          </div>
        ))}
        {fields.map((lines, field) => (
          <div
            key={field}
            data-setting-row=""
            className="skeleton-sweep flex min-h-13 min-w-0 items-start gap-6"
          >
            <span className={cn(textRoleClass('body'), 'flex h-lh w-1/5 shrink-0 items-center')}>
              <SkeletonBlock height="4" width="full" />
            </span>
            <span
              aria-hidden
              className={cn(
                textRoleClass('body'),
                'bg-well rounded-control block flex-1',
                FIELD_HEIGHT[lines],
              )}
            />
          </div>
        ))}
        {foot ? (
          <div data-setting-foot="" className="skeleton-sweep flex justify-end">
            <SkeletonBlock height="control" width="24" shape="control" />
          </div>
        ) : null}
      </SectionBleed>
    </Section>
  );
}

function BriefBlocks({ lines = 1 }: Readonly<{ lines?: number }>) {
  return (
    <Section>
      <SectionHeader>
        <TitleLine />
      </SectionHeader>
      <span className="skeleton-sweep grid gap-2">
        <span className="grid">
          <BodyLines lines={lines} />
        </span>
        <span className="flex gap-2">
          <SkeletonBlock height="control" width="32" shape="control" />
          <SkeletonBlock height="control" width="40-fit" shape="control" />
        </span>
      </span>
    </Section>
  );
}

function LineBlocks({ lines = 1 }: Readonly<{ lines?: number }>) {
  return (
    <span className="grid">
      <BodyLines lines={lines} />
    </span>
  );
}

const TOOLBAR_CONTROL = <span className="h-control-md block" />;

const PAGE_FRAME = {
  thread: 'plain',
  line: 'plain',
  table: 'bleed',
  figures: 'bleed',
  group: 'own',
  brief: 'own',
  facts: 'card',
  list: 'card',
  chart: 'card',
} as const satisfies Record<LoadingShape['kind'], string>;

export function PageShape({ shape }: Readonly<{ shape: LoadingShape }>) {
  const blocks = <ShapeBlocks shape={shape} />;
  if (shape.kind === 'figures' && shape.titled)
    return (
      <Section data-loading-shape={shape.kind}>
        <SectionHeader>
          <span className="flex h-6 items-center">
            <SkeletonBlock width="40-fit" />
          </span>
        </SectionHeader>
        <SectionBleed>{blocks}</SectionBleed>
      </Section>
    );
  if (shape.kind === 'table' && shape.toolbar)
    return (
      <Section data-loading-shape={shape.kind}>
        <SectionHeader search={TOOLBAR_CONTROL} actions={TOOLBAR_CONTROL} />
        <SectionBleed>{blocks}</SectionBleed>
      </Section>
    );
  switch (PAGE_FRAME[shape.kind]) {
    case 'plain':
      return (
        <div data-loading-shape={shape.kind} className="min-w-0">
          {blocks}
        </div>
      );
    case 'bleed':
      return <SectionBleed data-loading-shape={shape.kind}>{blocks}</SectionBleed>;
    case 'own':
      return <ShapeBody shape={shape} />;
    case 'card':
      return <Section data-loading-shape={shape.kind}>{blocks}</Section>;
  }
}

export function ComposerBlocks() {
  return (
    <span className="bg-panel border-rule rounded-card shadow-pop grid gap-1 border p-2">
      <span className="block h-7.5" />
      <span className="grid gap-2">
        <span className="h-control-md phone:block hidden" />
        <span className="h-control-md flex items-center justify-end">
          <SkeletonBlock height="8" width="8" shape="round" />
        </span>
      </span>
    </span>
  );
}

const FRAME_LAYOUT = {
  section: 'flex flex-col gap-section',
  report: 'flex flex-col gap-page-top',
  opening: THREAD_OPENING,
} as const;

export function OpeningTitleBlocks() {
  return (
    <span className="flex h-7 items-center justify-center">
      <SkeletonBlock height="5" width="60-fit" />
    </span>
  );
}

export function DockedComposerBlocks() {
  return (
    <div className="shrink-0 pt-2">
      <span className="max-w-chat mx-auto grid w-full gap-1">
        <span className="bg-panel border-rule rounded-card flex justify-end border p-1">
          <SkeletonBlock height="8" width="8" shape="round" />
        </span>
        <span className="h-control-md block" />
      </span>
    </div>
  );
}

export function SkeletonFrame({
  label,
  variant,
  layout,
  className,
  children,
}: Readonly<{
  label: string;
  variant: string;
  layout?: keyof typeof FRAME_LAYOUT;
  className?: string;
  children: ReactNode;
}>) {
  useSkeletonExit();
  return (
    <div
      aria-busy="true"
      data-skeleton={variant}
      className={cn('min-w-0', layout && FRAME_LAYOUT[layout], className)}
    >
      <LiveVerb label={label} />
      {children}
    </div>
  );
}

let revealedLoaders = 0;

export function LiveVerb({ label }: Readonly<{ label: string }>) {
  const [revealedAtMount] = useState(() => revealedLoaders > 0);
  const delayed = useAfterDelay(LOADING_INDICATOR_DELAY_MS, !revealedAtMount);
  const revealed = revealedAtMount || delayed;
  useEffect(() => {
    if (!revealed) return;
    revealedLoaders += 1;
    return () => {
      revealedLoaders -= 1;
    };
  }, [revealed]);
  return revealed ? <output aria-label={label} className="sr-only" /> : null;
}
