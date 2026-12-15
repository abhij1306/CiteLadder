import type { ReactNode } from 'react';
import { textRoleClass } from '@/components/ui/text-role';
import { cn } from '@/lib/utils';

const FOOT = cn(textRoleClass('caption'), 'border-rule flex flex-wrap items-center border-t pt-3');

export function MetaFooter({
  children,
  trailing,
}: Readonly<{ children: ReactNode; trailing?: ReactNode }>) {
  if (!trailing) return <footer className={cn(FOOT, 'gap-x-4 gap-y-1')}>{children}</footer>;
  return (
    <footer className={cn(FOOT, 'justify-between gap-2')}>
      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1">{children}</div>
      {trailing}
    </footer>
  );
}
