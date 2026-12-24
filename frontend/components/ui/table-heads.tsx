import type { ReactNode } from 'react';

import { TableHead } from '@/components/ui/table';
import { Tooltip } from '@/components/ui/tooltip';

import { ArrowDown } from '@/lib/icons';
import { textRoleClass } from '@/components/ui/text-role';
import { cn } from '@/lib/utils';

export function HeadSublabel({ children }: Readonly<{ children: ReactNode }>) {
  return <span className={cn(textRoleClass('table-head'), 'block')}>{children}</span>;
}

type HeadOptions = { numeric?: boolean; desktopOnly?: boolean; resizer?: ReactNode };

const SORT_ALIGN = {
  start: { column: 'items-start', row: 'justify-start text-left' },
  end: { column: 'items-end', row: 'justify-end text-right' },
} as const;

export function HintedTableHead({
  label,
  sublabel,
  hint,
  numeric,
  desktopOnly,
  resizer,
}: Readonly<{ label: string; sublabel?: string; hint: string } & HeadOptions>) {
  return (
    <TableHead numeric={numeric} desktopOnly={desktopOnly} resizer={resizer}>
      <Tooltip content={hint} reach="tap">
        <button
          type="button"
          className={cn(
            'focus-ring rounded-mark min-h-control-sm inline-flex cursor-default flex-col justify-center',
            numeric ? SORT_ALIGN.end.column : SORT_ALIGN.start.column,
          )}
        >
          <span>{label}</span>
          {sublabel ? <HeadSublabel>{sublabel}</HeadSublabel> : null}
        </button>
      </Tooltip>
    </TableHead>
  );
}

export function SortableTableHead({
  label,
  active,
  descending,
  onSort,
  numeric,
  sublabel,
  hint,
  desktopOnly,
  resizer,
}: Readonly<{
  desktopOnly?: boolean;
  resizer?: ReactNode;
  label: string;
  active: boolean;
  descending: boolean;
  onSort: () => void;
  numeric?: boolean;
  sublabel?: string;
  hint?: string;
}>) {
  let ariaSort: 'ascending' | 'descending' | undefined;
  if (active) ariaSort = descending ? 'descending' : 'ascending';
  const align = numeric ? SORT_ALIGN.end : SORT_ALIGN.start;
  const button = (
    <button
      type="button"
      onClick={onSort}
      className={cn(
        'focus-ring inline-flex min-h-control-sm w-full flex-col justify-center rounded-mark transition-colors',
        align.column,
        !active && 'hover:text-ink',
      )}
    >
      <span
        className={cn(
          'inline-flex w-full items-center gap-1',
          numeric ? 'flex-row-reverse justify-start text-right' : align.row,
        )}
      >
        <span>{label}</span>
        <ArrowDown
          className={cn(
            'size-3 shrink-0 transition-transform',
            active ? !descending && 'rotate-180' : 'opacity-0 group-hover:opacity-disabled',
          )}
          aria-hidden
        />
      </span>
      {sublabel ? <HeadSublabel>{sublabel}</HeadSublabel> : null}
    </button>
  );
  return (
    <TableHead
      numeric={numeric}
      desktopOnly={desktopOnly}
      aria-sort={ariaSort}
      className="group"
      resizer={resizer}
    >
      {hint ? (
        <Tooltip content={hint} reach="tap">
          {button}
        </Tooltip>
      ) : (
        button
      )}
    </TableHead>
  );
}
