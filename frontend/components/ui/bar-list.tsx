import type { ReactNode } from 'react';

import { cn } from '@/lib/utils';
import { ProportionFill } from '@/components/ui/proportion-fill';
import { textRoleClass } from '@/components/ui/text-role';

export type BarListRow = Readonly<{
  key: string;
  label: ReactNode;
  mark?: ReactNode;
  value: number;
  detail?: string;
  figure: string;
}>;

type Heads = readonly [string, string] | readonly [string, string, string];

export function BarList({
  rows,
  label,
  heads,
}: Readonly<{ rows: readonly BarListRow[]; label: string; heads: Heads }>) {
  const top = Math.max(0, ...rows.map((row) => row.value));
  const detailed = heads.length === 3;
  const columns = detailed
    ? 'grid-cols-[minmax(0,1fr)_auto_auto]'
    : 'grid-cols-[minmax(0,1fr)_auto]';
  return (
    <div className={cn('grid min-w-0', detailed ? [columns, 'gap-x-3 gap-y-2'] : 'gap-2')}>
      <div
        aria-hidden
        className={
          detailed
            ? cn(textRoleClass('table-head'), 'text-ink col-span-3 grid grid-cols-subgrid')
            : cn(textRoleClass('table-head'), 'text-ink flex justify-between gap-3')
        }
      >
        {heads.map((head, index) => (
          <span key={head} className={index > 0 && detailed ? 'text-right' : undefined}>
            {head}
          </span>
        ))}
      </div>
      <ul
        aria-label={label}
        className={
          detailed
            ? 'col-span-3 m-0 grid list-none grid-cols-subgrid gap-y-1 p-0'
            : 'm-0 grid list-none gap-1 p-0'
        }
      >
        {rows.map((row) => (
          <li
            key={row.key}
            className={
              detailed
                ? 'col-span-3 grid grid-cols-subgrid items-center'
                : cn('grid items-center gap-3', columns)
            }
          >
            <span className="relative flex min-w-0 items-center">
              <ProportionFill
                value={row.value}
                of={top}
                shape="backdrop"
                tone="bg-well rounded-control"
              />
              <span
                className={cn(
                  textRoleClass('plain'),
                  'relative flex min-w-0 items-center gap-2 px-3 py-1.5',
                )}
              >
                {row.mark}
                <span className="truncate">{row.label}</span>
              </span>
            </span>
            {detailed ? (
              <span className={cn(textRoleClass('plain'), 'text-right tabular-nums')}>
                {row.detail}
              </span>
            ) : null}
            <span className={cn(textRoleClass('plain'), 'text-right tabular-nums')}>
              {row.figure}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
