import { Fragment, isValidElement, type ComponentProps, type ReactNode } from 'react';

import { Absence } from '@/components/ui/absence';
import { ClampText } from '@/components/ui/clamp-text';
import { Delta } from '@/components/ui/delta';
import { FIGURE_MIN_WIDTH, useStripWidth } from '@/components/ui/figure-rows';
import { InfoHint } from '@/components/ui/info-hint';
import { useScrollFrame } from '@/components/ui/scroll-edges';
import { Section, SectionBleed, useOnPage } from '@/components/ui/section';
import { TextLink } from '@/components/ui/text-link';
import { textRoleClass, type TextRole } from '@/components/ui/text-role';
import {
  type Absent,
  availabilityLabel,
  type DataAvailabilityState,
  type Formatted,
  isAbsent,
} from '@/lib/format';
import type { IconGlyph } from '@/lib/icons';
import { cn } from '@/lib/utils';

type FigureValue = {
  value: ReactNode | Absent;
  icon?: IconGlyph;
};

type FigureAction =
  | { onSelect?: undefined; actionLabel?: undefined; selected?: undefined }
  | { onSelect: () => void; actionLabel: string; selected?: boolean };

type FigureLink = Readonly<
  { label: string } & (
    | { href: string; projectId?: string; onSelect?: undefined }
    | { onSelect: () => void; href?: undefined; projectId?: undefined }
  )
>;

export type FigureSegment = Readonly<
  {
    key: string;
    label: ReactNode;
    missingState?: DataAvailabilityState;
    missingLabel?: string;
    loading?: boolean;
    marker?: ReactNode;
    caption?: ReactNode;
    delta?: ReactNode;
    sub?: ReactNode;
    comparison?: Readonly<{ label: ReactNode; value: Formatted | null }>;
    action?: FigureLink;
  } & FigureValue &
    FigureAction
>;

export function FigureStrip({
  segments,
  label,
  testId,
  subLine = false,
  textValues = false,
  labelRole = 'caption',
}: Readonly<{
  segments: readonly FigureSegment[];
  label?: string;
  testId?: string;
  subLine?: boolean;
  textValues?: boolean;
  labelRole?: LabelRole;
}>) {
  const { ref, width } = useStripWidth<HTMLDListElement>();
  const narrow = width / segments.length < FIGURE_MIN_WIDTH;
  const { ref: scrollRef, region, frame } = useScrollFrame({ label });
  const content = (
    <>
      <SectionBleed {...frame}>
        <div ref={scrollRef} {...region} data-figure-strip="">
          <dl // NOSONAR
            ref={ref}
            role={label ? 'group' : undefined}
            aria-label={label}
            data-testid={testId}
            className="flex min-w-0"
          >
            {segments.map((segment, index) => (
              <FigureCell
                key={segment.key}
                segment={segment}
                index={index}
                subLine={subLine}
                textValues={textValues}
                narrow={narrow}
                labelRole={labelRole}
              />
            ))}
          </dl>
        </div>
      </SectionBleed>
    </>
  );
  return useOnPage() ? <Section>{content}</Section> : content;
}

function FigureCell({
  segment,
  index,
  subLine,
  textValues,
  narrow,
  labelRole,
}: Readonly<{
  segment: FigureSegment;
  index: number;
  subLine: boolean;
  textValues: boolean;
  narrow: boolean;
  labelRole: LabelRole;
}>) {
  const pressable = Boolean(segment.onSelect);
  return (
    <div
      data-figure-cell=""
      data-sub-line={subLine || undefined}
      data-label-lines={narrow ? 2 : undefined}
      data-pressable={pressable || undefined}
      data-selected={segment.selected || undefined}
      style={{ '--reveal-index': index }}
      className={cn(
        'relative min-w-0',
        pressable && !segment.selected && 'hover:overlay-hover active:overlay-pressed',
      )}
    >
      <FigureLabel segment={segment} subLine={subLine} labelRole={labelRole} />
      <FigureValueLine segment={segment} textValues={textValues} />
      {subLine ? <FigureSub segment={segment} /> : null}
      {pressable ? (
        <button
          type="button"
          onClick={segment.onSelect}
          aria-label={segment.actionLabel}
          aria-pressed={segment.selected}
          className="focus-ring absolute inset-0"
        />
      ) : null}
    </div>
  );
}

type LabelRole = Extract<TextRole, 'caption' | 'body'>;

type FigurePart = Readonly<{
  segment: FigureSegment;
  subLine?: boolean;
  textValues?: boolean;
  labelRole?: LabelRole;
}>;

function Block({ className }: Readonly<{ className: string }>) {
  return <span aria-hidden data-figure-block="" className={cn('bg-well block', className)} />;
}

function FigureLabel({ segment, subLine, labelRole = 'caption' }: FigurePart) {
  let text: ReactNode;
  if (segment.loading)
    text = (
      <span data-figure-block="" className="bg-well box-decoration-clone text-transparent">
        {segment.label}
      </span>
    );
  else if (segment.action)
    text = (
      <span className={cn('min-w-0', pressableLayer(segment))}>
        <FigureLabelLink action={segment.action}>{segment.label}</FigureLabelLink>
      </span>
    );
  else text = <span className="min-w-0">{segment.label}</span>;
  const hint = segment.loading ? null : <FigureHint segment={segment} subLine={subLine} />;
  const Glyph = segment.icon;
  return (
    <dt className={cn(textRoleClass(labelRole), 'block min-w-0')}>
      {Glyph ? <Glyph aria-hidden className="me-2 inline size-3.5 shrink-0 align-middle" /> : null}
      {text}
      {segment.marker || hint ? (
        <span data-figure-hint-glue="">
          <span
            className={cn(
              'ms-2 inline-flex h-[1lh] items-center gap-2 align-top',
              pressableLayer(segment),
            )}
          >
            {segment.marker}
            {hint}
          </span>
        </span>
      ) : null}
    </dt>
  );
}

function pressableLayer(segment: FigureSegment) {
  return segment.onSelect ? 'relative z-raised' : undefined;
}

function FigureValueLine({ segment, textValues }: FigurePart) {
  const delta = segment.loading || !reportsChange(segment.delta) ? null : segment.delta;
  return (
    <dd
      data-figure-value=""
      data-reveal={segment.loading ? undefined : ''}
      className="flex min-w-0 items-baseline gap-2 whitespace-nowrap"
    >
      <FigureValue segment={segment} textValues={textValues} />
      {delta ? (
        <span
          data-figure-delta=""
          className={cn(textRoleClass('caption-strong'), 'min-w-0 truncate')}
        >
          {delta}
        </span>
      ) : null}
    </dd>
  );
}

function FigureSub({ segment }: FigurePart) {
  return (
    <dd className={cn(textRoleClass('caption'), 'min-w-0')}>
      {segment.sub && !segment.loading ? <ClampText phoneWrap>{segment.sub}</ClampText> : ' '}
    </dd>
  );
}

function reportsChange(delta: ReactNode): boolean {
  if (delta == null || delta === false) return false;
  if (isValidElement<ComponentProps<typeof Delta>>(delta) && delta.type === Delta)
    return typeof delta.props.value === 'number' && Number.isFinite(delta.props.value);
  return true;
}

function FigureValue({ segment, textValues }: FigurePart) {
  const valueText = textRoleClass(textValues ? 'heading' : 'figure');
  if (segment.loading)
    return (
      <span className="flex items-center self-center">
        <span className="sr-only">Loading</span>
        <Block className="h-4 w-16" />
      </span>
    );
  const { value } = segment;
  if (isValidElement(value) && value.type === Absence)
    return <span className={valueText}>{value}</span>;
  if (value == null || isAbsent(value))
    return (
      <span className={valueText}>
        <Absence state={value?.absent ?? segment.missingState} label={segment.missingLabel} />
      </span>
    );
  if (typeof value === 'string' || typeof value === 'number')
    return (
      <span
        className={cn(
          valueText,
          'max-w-full truncate',
          textValues ? 'phone:whitespace-normal min-w-0' : 'shrink-0',
        )}
        title={String(value)}
      >
        {String(value)}
      </span>
    );
  return <div className={cn(valueText, 'flex min-w-0 items-center gap-2')}>{value}</div>;
}

function FigureHint({ segment, subLine }: FigurePart) {
  const parts = [
    { key: 'caption', node: segment.caption },
    { key: 'sub', node: subLine ? null : segment.sub },
    { key: 'comparison', node: comparisonText(segment) },
  ].filter((part) => Boolean(part.node));
  if (!parts.length) return null;
  const name = typeof segment.label === 'string' ? segment.label : segment.key;
  return (
    <InfoHint label={`Basis of ${name}`}>
      {parts.map((part, index) => (
        <Fragment key={part.key}>
          {index ? ' · ' : null}
          {part.node}
        </Fragment>
      ))}
    </InfoHint>
  );
}

function comparisonText(segment: FigureSegment): ReactNode {
  const { comparison } = segment;
  if (!comparison) return null;
  return (
    <span data-figure-comparison="">
      {comparison.label}:{' '}
      <span className="tabular-nums">
        {comparison.value === null || isAbsent(comparison.value)
          ? (segment.missingLabel ??
            availabilityLabel(comparison.value?.absent ?? segment.missingState ?? 'not_measured'))
          : comparison.value}
      </span>
    </span>
  );
}

function FigureLabelLink({
  action,
  children,
}: Readonly<{ action: FigureLink; children: ReactNode }>) {
  if (action.onSelect)
    return (
      <TextLink asChild text="inherit" underline="hover">
        <button type="button" className="text-start" onClick={action.onSelect}>
          {children}
        </button>
      </TextLink>
    );
  return (
    <TextLink href={action.href} projectId={action.projectId} text="inherit" underline="hover">
      {children}
    </TextLink>
  );
}
