import { useId, type ReactNode } from 'react';

import { Icon } from '@/components/ui/icon';
import { Text } from '@/components/ui/typography';
import { Check } from '@/lib/icons';
import { cn } from '@/lib/utils';
import './choice-tile.css';

const TILE_COLUMNS = 4;

export function ChoiceTileGroup({
  label,
  children,
}: Readonly<{ label: string; children: ReactNode }>) {
  const labelId = useId();
  return (
    <fieldset aria-labelledby={labelId} className="grid gap-2">
      <Text as="span" id={labelId} variant="caption-strong" tone="ink-2">
        {label}
      </Text>
      <div className="phone:grid-cols-2 grid grid-cols-4 gap-2">{children}</div>
    </fieldset>
  );
}

export type ChoiceTileStatus = 'selected' | 'available' | 'connect';

const STATUS_WORD = {
  selected: 'Selected',
  available: 'Not selected',
  connect: '+ Connect',
} as const satisfies Record<ChoiceTileStatus, string>;

export function ChoiceTile({
  lead,
  label,
  status,
  srStatus,
  expanded,
  controls,
  onClick,
}: Readonly<{
  lead?: ReactNode;
  label: string;
  status: ChoiceTileStatus;
  srStatus?: string;
  expanded?: boolean;
  controls?: string;
  onClick: () => void;
}>) {
  const selected = status === 'selected';
  return (
    <button
      type="button"
      aria-pressed={selected}
      aria-expanded={expanded}
      aria-controls={expanded ? controls : undefined}
      onClick={onClick}
      className={cn(
        'focus-ring rounded-control relative flex min-w-0 flex-col items-start gap-1 border px-3 py-2 text-left transition-colors',
        selected || expanded
          ? 'border-accent bg-accent-wash'
          : 'border-control-line bg-panel hover:overlay-hover',
      )}
    >
      <span className="text-label text-ink flex max-w-full min-w-0 items-start gap-2 pe-5">
        {lead}
        <span className="min-w-0 text-balance">{label}</span>
        {srStatus ? <span className="sr-only">, {srStatus}</span> : null}
      </span>
      <span
        aria-hidden
        className={cn('text-caption', status === 'connect' ? 'text-accent-text' : 'text-ink-2')}
      >
        {STATUS_WORD[status]}
      </span>
      {selected ? (
        <span aria-hidden className="absolute top-2 right-2 flex">
          <Icon icon={Check} tone="accent" size="flush" />
        </span>
      ) : null}
    </button>
  );
}

export function ChoiceStrip({
  id,
  label,
  column,
  children,
}: Readonly<{ id?: string; label: string; column: number; children: ReactNode }>) {
  const at = `${((column + 0.5) / TILE_COLUMNS) * 100}%`;
  return (
    <section
      id={id}
      aria-label={label}
      data-choice-strip=""
      style={{ '--choice-strip-at': at }}
      className="rounded-control border-accent bg-accent-wash border p-3"
    >
      {children}
    </section>
  );
}
