import type { ReactNode } from 'react';

import { ProportionFill, ProportionMark } from '@/components/ui/proportion-fill';
import { cn } from '@/lib/utils';
import { textRoleClass } from '@/components/ui/text-role';

const WHISKER_FILL = [
  'bg-data-rival-1',
  'bg-data-rival-2',
  'bg-data-rival-3',
  'bg-data-rival-4',
] as const;

export type Whisker = Readonly<{
  key: string;
  name: string;
  mark?: ReactNode;
  best: number;
  median: number;
  worst: number;
  you: boolean;
}>;

function ticksTo(max: number) {
  const step = Math.max(1, Math.ceil((max - 1) / 4));
  const ticks: number[] = [];
  for (let rank = 1; rank <= max; rank += step) ticks.push(rank);
  return ticks;
}

const AXIS_ROW = 'grid grid-cols-[2.5rem_minmax(0,1fr)] gap-2';

export function RankWhiskers({
  items,
  label,
}: Readonly<{ items: readonly Whisker[]; label: string }>) {
  const max = Math.max(2, ...items.map((item) => item.worst));
  const span = max - 1;
  return (
    <figure aria-label={label} className="m-0 grid min-w-0 gap-2">
      <div className={AXIS_ROW}>
        <div aria-hidden className={cn(textRoleClass('caption'), 'relative h-56')}>
          {ticksTo(max).map((rank) => (
            <ProportionMark key={rank} at={rank - 1} of={span} shape="tick">
              #{rank}
            </ProportionMark>
          ))}
        </div>
        <div className="border-rule grid h-56 auto-cols-fr grid-flow-col border-b">
          {items.map((item, index) => {
            const fill = item.you ? 'bg-data-you' : WHISKER_FILL[index % WHISKER_FILL.length];
            return (
              <div key={item.key} className="relative">
                <span className="sr-only">
                  {item.name}: best #{item.best}, median #{item.median}, worst #{item.worst}
                </span>
                <ProportionFill
                  shape="whisker"
                  from={item.best - 1}
                  value={item.worst - item.best}
                  of={span}
                  tone={fill}
                />
                <ProportionMark at={item.best - 1} of={span} shape="cap" tone={fill} />
                <ProportionMark at={item.worst - 1} of={span} shape="cap" tone={fill} />
                <ProportionMark at={item.median - 1} of={span} shape="median" />
              </div>
            );
          })}
        </div>
      </div>
      <div aria-hidden className={AXIS_ROW}>
        <span />
        <div className="grid auto-cols-fr grid-flow-col gap-2">
          {items.map((item) => (
            <span
              key={item.key}
              className={cn(
                'text-caption flex min-w-0 items-center justify-center gap-1',
                item.you ? 'text-ink' : 'text-ink-2',
              )}
            >
              {item.mark}
              <span className="truncate">{item.name}</span>
            </span>
          ))}
        </div>
      </div>
    </figure>
  );
}
