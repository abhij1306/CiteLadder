import type { ReactNode } from 'react';
import { textRoleClass } from '@/components/ui/text-role';
import { cn } from '@/lib/utils';

const FOOT = cn(
  textRoleClass('caption'),
  'border-rule flex flex-wrap items-center gap-x-4 gap-y-1 border-t pt-3',
);

export function MetaFooter({ children }: Readonly<{ children: ReactNode }>) {
  return <footer className={FOOT}>{children}</footer>;
}
