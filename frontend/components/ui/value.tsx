import { Absence } from '@/components/ui/absence';
import { textRoleClass } from '@/components/ui/text-role';
import { type DataAvailabilityState, type Formatted, isAbsent } from '@/lib/format';
import { cn } from '@/lib/utils';

type ValueText = 'figure' | 'body';

const SLOT: Record<ValueText, string> = {
  figure: 'min-h-(--text-figure--line-height)',
  body: 'min-h-body-line',
};

type ValueProps = Readonly<{
  value: Formatted | null;
  absent?: DataAvailabilityState;
  text?: ValueText;
}>;

export function Value({ value, absent = 'not_measured', text = 'body' }: ValueProps) {
  const slot = cn('inline-flex items-center gap-1', SLOT[text]);
  if (value === null || isAbsent(value))
    return (
      <span className={slot}>
        <Absence state={value?.absent ?? absent} />
      </span>
    );
  return (
    <span className={slot}>
      <span className={cn(textRoleClass(text), 'whitespace-nowrap tabular-nums')}>{value}</span>
    </span>
  );
}
