import type { ReactNode } from 'react';

import { cn } from '@/lib/utils';

const FILL_SHAPE = {
  bar: 'h-full w-(--share)',
  whisker: 'absolute top-(--share-at) left-1/2 h-(--share) w-0.5 -translate-x-1/2',
  backdrop: 'absolute inset-y-0 left-0 w-(--share)',
  scale: 'block h-full fill-share transition-meter',
  slide: 'block h-full rounded-full fill-slide transition-fill-slide',
} as const;

const MARK_SHAPE = {
  tick: 'absolute top-(--share-at) right-0 -translate-y-1/2 tabular-nums',
  cap: 'absolute top-(--share-at) left-1/2 h-0.5 w-6 -translate-x-1/2',
  median:
    'bg-mark-ink absolute top-(--share-at) left-1/2 h-1 w-8 -translate-x-1/2 -translate-y-1/2 rounded-full',
} as const;

export function proportion({
  value,
  of,
}: Readonly<{ value: number | null; of: number }>): number | null {
  if (value === null || of <= 0) return null;
  return (Math.min(of, Math.max(0, value)) * 100) / of;
}

const percent = (share: number | null) => `${share ?? 0}%`;

export function ProportionFill({
  value,
  of,
  tone,
  from = 0,
  shape = 'bar',
}: Readonly<{
  value: number | null;
  of: number;
  tone?: string;
  from?: number;
  shape?: keyof typeof FILL_SHAPE;
}>) {
  const share = proportion({ value, of });
  if (share === null) return null;
  return (
    <span
      aria-hidden
      className={cn(FILL_SHAPE[shape], tone)}
      style={{ '--share': percent(share), '--share-at': percent(proportion({ value: from, of })) }}
    />
  );
}

export function ProportionMark({
  at,
  of,
  shape,
  tone,
  children,
}: Readonly<{
  at: number;
  of: number;
  shape: keyof typeof MARK_SHAPE;
  tone?: string;
  children?: ReactNode;
}>) {
  const share = proportion({ value: at, of });
  if (share === null) return null;
  return (
    <span
      aria-hidden
      className={cn(MARK_SHAPE[shape], tone)}
      style={{ '--share-at': percent(share) }}
    >
      {children}
    </span>
  );
}
