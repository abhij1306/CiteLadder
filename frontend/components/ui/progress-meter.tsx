import { useId } from 'react';

import { MeterTrack } from '@/components/ui/meter';
import { formatPercent } from '@/lib/format';
import { textRoleClass } from '@/components/ui/text-role';
import { cn } from '@/lib/utils';

const MAX = 100;

export function ProgressMeter({ label, value }: Readonly<{ label: string; value: number }>) {
  const labelId = useId();
  const clamped = Math.min(MAX, Math.max(0, value));
  const shown = formatPercent(clamped / MAX);
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 items-baseline justify-between gap-3">
        <span id={labelId} className={cn(textRoleClass('plain'), 'truncate')}>
          {label}
        </span>
        <span className={cn(textRoleClass('description'), 'whitespace-nowrap tabular-nums')}>
          {shown}
        </span>
      </div>
      <progress
        className="sr-only"
        aria-labelledby={labelId}
        max={MAX}
        value={clamped}
        aria-valuetext={shown}
      />
      <MeterTrack
        value={clamped}
        max={MAX}
        fill="bg-data-you"
        shape="progress"
        semantics={{ kind: 'decorative' }}
      />
    </div>
  );
}
