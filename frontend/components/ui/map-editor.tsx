import type { ComponentPropsWithoutRef, ReactNode } from 'react';

import { Icon } from '@/components/ui/icon';
import { Plus } from '@/lib/icons';
import { cn } from '@/lib/utils';
import { FIELD_TYPE } from '@/components/ui/input';
import { textRoleClass } from '@/components/ui/text-role';

const MAP_GRID =
  'column-split:grid-cols-[minmax(144px,22%)_repeat(3,minmax(0,1fr))_36px] column-split:gap-0';

export function MapGridHead({ lead, heads }: Readonly<{ lead: string; heads: readonly string[] }>) {
  return (
    <div
      aria-hidden
      className={cn(
        MAP_GRID,
        textRoleClass('table-head'),
        'text-ink',
        'border-rule column-split:grid h-table-head bg-table-head-ground grid hidden items-center gap-1 border-b',
      )}
    >
      <span className="px-panel-inset">{lead}</span>
      {heads.map((head) => (
        <span key={head} className="px-3">
          {head}
        </span>
      ))}
      <span />
    </div>
  );
}

export function MapGridRow({
  children,
  ...props
}: Readonly<Omit<ComponentPropsWithoutRef<'li'>, 'className' | 'style'>>) {
  return (
    <li {...props} className={cn(MAP_GRID, 'border-rule column-split:p-0 grid gap-1 border-b p-2')}>
      {children}
    </li>
  );
}

export function MapGridLead({ label, children }: Readonly<{ label: string; children: ReactNode }>) {
  return (
    <div className="column-split:px-panel-inset column-split:py-3 column-split:items-start flex min-w-0 items-center justify-between gap-2 px-2 pt-1">
      <span className={cn(textRoleClass('label'), 'min-w-0 break-words')}>{label}</span>
      {children}
    </div>
  );
}

export function MapGridCell({ label, children }: Readonly<{ label: string; children: ReactNode }>) {
  return (
    <div className="column-split:border-s column-split:border-rule column-split:p-row-inset min-w-0">
      <p aria-hidden className={cn(textRoleClass('caption'), 'column-split:hidden px-2 pt-1')}>
        {label}
      </p>
      {children}
    </div>
  );
}

export function MapGridEnd({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <div className="column-split:flex column-split:border-s column-split:border-rule pt-row-inset hidden items-start justify-center">
      {children}
    </div>
  );
}

export function MapAddRow({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <div className="focus-frame border-rule px-panel-inset min-h-row flex items-center gap-2 border-t border-transparent">
      <Icon icon={Plus} tone="ink-2" />
      {children}
    </div>
  );
}

export function BareInput(
  props: Readonly<Omit<ComponentPropsWithoutRef<'input'>, 'className' | 'style'>>,
) {
  return (
    <input
      {...props}
      className={cn(
        FIELD_TYPE,
        'placeholder:text-ink-placeholder min-h-control-md flex-1 bg-transparent',
      )}
    />
  );
}

export function FactRow({
  label,
  count,
  children,
}: Readonly<{ label: string; count?: string; children: ReactNode }>) {
  return (
    <div className="column-split:grid-cols-label-value grid min-w-0 items-center gap-x-3 gap-y-1">
      <div>
        <p className={textRoleClass('label')}>{label}</p>
        {count ? <p className={cn(textRoleClass('caption'), 'tabular-nums')}>{count}</p> : null}
      </div>
      <div className="min-w-0">{children}</div>
    </div>
  );
}
