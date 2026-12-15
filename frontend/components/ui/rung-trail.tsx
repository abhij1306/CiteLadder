import type { ReactNode } from 'react';

import { Icon } from '@/components/ui/icon';
import { Spinner } from '@/components/ui/spinner';
import { textRoleClass } from '@/components/ui/text-role';
import { Check, ChevronRight, CircleHelp, X } from '@/lib/icons';
import { cn } from '@/lib/utils';

export type RungStatus = 'pending' | 'running' | 'done' | 'failed' | 'unavailable' | 'unknown';

export type TrailStep = Readonly<{
  id?: string;
  label: string;
  status: RungStatus;
  detail?: string | null;
  time?: string;
}>;

const STATUS_WORD = {
  pending: 'Waiting',
  running: 'Running',
  done: 'Done',
  failed: 'Failed',
  unavailable: 'Unavailable',
  unknown: 'Unknown',
} as const satisfies Record<RungStatus, string>;

function rungFace(status: RungStatus) {
  switch (status) {
    case 'pending':
      return 'bg-rule';
    case 'running':
      return 'bg-accent animate-live-rung';
    case 'done':
      return 'bg-accent';
    case 'failed':
      return 'bg-negative';
    case 'unavailable':
      return 'bg-well';
    case 'unknown':
      return 'border border-control-line';
    default: {
      const unreachable: never = status;
      return unreachable;
    }
  }
}

function StepGlyph({ status }: Readonly<{ status: RungStatus }>) {
  if (status === 'done') return <Icon icon={Check} tone="ink-2" size="flush" />;
  if (status === 'failed') return <Icon icon={X} tone="negative" size="flush" />;
  if (status === 'unknown') return <Icon icon={CircleHelp} tone="ink-2" size="flush" />;
  return null;
}

export function RungTrail({
  steps,
  label,
  size = 'md',
  className,
}: Readonly<{
  steps: readonly TrailStep[];
  label: string;
  size?: RowSize;
  className?: string;
}>) {
  return (
    <ol
      aria-label={label}
      data-rung-trail="vertical"
      className={cn('m-0 flex min-w-0 list-none flex-col p-0', className)}
    >
      {steps.map((step, index) => (
        <RungRow
          key={step.id ?? step.label}
          step={step}
          first={index === 0}
          last={index === steps.length - 1}
          size={size}
        />
      ))}
    </ol>
  );
}

type RowSize = 'md' | 'lg';

const ROW_SIZE = {
  md: {
    row: 'pb-2',
    rail: 'h-5',
    line: 'h-5',
    railTop: 'top-2.5',
    bridge: '-bottom-2 h-auto',
    gap: '',
    label: (running: boolean) => textRoleClass(running ? 'label' : 'body'),
  },
  lg: {
    row: '',
    rail: '',
    line: 'h-6',
    railTop: 'top-3',
    bridge: 'bottom-0',
    gap: 'pb-3',
    label: (running: boolean) => textRoleClass(running ? 'heading' : 'body-lg'),
  },
} as const satisfies Record<RowSize, unknown>;

function RungRow({
  step,
  first,
  last,
  size,
}: Readonly<{ step: TrailStep; first: boolean; last: boolean; size: RowSize }>) {
  const geometry = ROW_SIZE[size];
  return (
    <li
      aria-current={step.status === 'running' ? 'step' : undefined}
      data-rung-status={step.status}
      className={cn(
        'grid grid-cols-[0.75rem_1rem_minmax(0,1fr)_auto] gap-x-2 last:pb-0',
        geometry.row,
      )}
    >
      <span aria-hidden className={cn('relative flex justify-center', geometry.rail)}>
        <span
          className={cn(
            'bg-rule absolute left-1/2 w-px -translate-x-1/2',
            first ? geometry.railTop : 'top-0',
            last ? 'h-0' : geometry.bridge,
          )}
        />
        <span className={cn('relative flex items-center', geometry.line)}>
          <span className={cn('block size-2 rounded-full', rungFace(step.status))} />
        </span>
      </span>
      <span aria-hidden className={cn('flex items-center', geometry.line)}>
        <StepGlyph status={step.status} />
      </span>
      <span className={cn('flex min-w-0 flex-col', !last && geometry.gap)}>
        <span
          className={cn(
            geometry.label(step.status === 'running'),
            step.status === 'pending' && 'text-ink-2',
          )}
        >
          {step.label}
          <span className="sr-only">, {STATUS_WORD[step.status]}</span>
        </span>
        {step.detail ? (
          <span
            className={cn(
              textRoleClass('caption'),
              'break-words',
              step.status === 'failed' && 'text-negative',
            )}
          >
            {step.detail}
          </span>
        ) : null}
        {!step.detail && step.status === 'unavailable' ? (
          <span aria-hidden className={textRoleClass('caption')}>
            {STATUS_WORD.unavailable}
          </span>
        ) : null}
      </span>
      <span className={cn(textRoleClass('caption'), 'min-w-[6ch] text-right tabular-nums')}>
        {step.time}
      </span>
    </li>
  );
}

export function FoldedTrail({
  summary,
  live,
  label,
  steps,
  empty,
}: Readonly<{
  summary?: ReactNode;
  live?: Readonly<{ status: string; seconds: number }>;
  label: string;
  steps: readonly TrailStep[];
  empty?: string;
}>) {
  return (
    <>
      <details className="group grid min-w-0">
        <summary
          className={cn(
            textRoleClass('caption'),
            'focus-ring rounded-control flex min-h-6 min-w-0 cursor-pointer list-none items-center gap-2 whitespace-nowrap [&::-webkit-details-marker]:hidden',
          )}
        >
          {live ? <Spinner /> : null}
          <span className="min-w-0 truncate">{live ? live.status : summary}</span>
          {live ? (
            <span className="text-caption shrink-0 text-current tabular-nums">{live.seconds}s</span>
          ) : null}
          <Icon icon={ChevronRight} tone="ink-2" size="flush" turnOnOpen />
        </summary>
        <div className="pt-3">
          {steps.length ? (
            <RungTrail steps={steps} label={label} />
          ) : (
            <p className={textRoleClass('caption')}>{empty}</p>
          )}
        </div>
      </details>
      {live ? (
        <output aria-live="polite" className="sr-only">
          {live.status}
        </output>
      ) : null}
    </>
  );
}
