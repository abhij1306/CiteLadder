import type { ReactNode } from 'react';
import { textRoleClass } from '@/components/ui/text-role';
import { cn } from '@/lib/utils';

export function LegendRow({ children, end }: Readonly<{ children: ReactNode; end?: ReactNode }>) {
  return (
    <legend className={cn(textRoleClass('label'), 'flex w-full justify-between gap-2 pb-1')}>
      {children}
      {end}
    </legend>
  );
}
