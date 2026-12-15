import { SERIES_FILL, type SeriesTone } from '@/components/ui/series-palette';
import { ProportionFill } from '@/components/ui/proportion-fill';
import { cn } from '@/lib/utils';
import { textRoleClass } from '@/components/ui/text-role';

type SharePart = Readonly<{ key: string; label: string; value: number; tone: SeriesTone }>;

export function ShareSwatch({ tone }: Readonly<{ tone: SeriesTone }>) {
  return <span aria-hidden className={cn('rounded-mark size-2 shrink-0', SERIES_FILL[tone])} />;
}

export function ShareBar({
  parts,
  label,
}: Readonly<{ parts: readonly SharePart[]; label: string }>) {
  const total = parts.reduce((sum, part) => sum + part.value, 0);
  return (
    <span className="inline-flex">
      <span className="sr-only">{label}</span>
      <span aria-hidden className="rounded-mark bg-well flex h-2 w-30 gap-px overflow-hidden">
        {parts.map((part) => (
          <ProportionFill
            key={part.key}
            value={part.value}
            of={total}
            tone={SERIES_FILL[part.tone]}
          />
        ))}
      </span>
    </span>
  );
}

export function ShareLegend({
  items,
  label,
}: Readonly<{ items: readonly Omit<SharePart, 'value'>[]; label: string }>) {
  return (
    <ul aria-label={label} className="m-0 flex list-none flex-wrap gap-x-3 gap-y-1 p-0">
      {items.map((item) => (
        <li key={item.key} className={cn(textRoleClass('caption'), 'flex items-center gap-1')}>
          <ShareSwatch tone={item.tone} />
          {item.label}
        </li>
      ))}
    </ul>
  );
}
