import type { ReactNode } from 'react';

import { wellClasses } from '@/components/ui/slip';
import { textRoleClass } from '@/components/ui/text-role';
import { cn } from '@/lib/utils';

export function UserBubble({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <div
      className={wellClasses(
        cn(textRoleClass('plain'), 'flex max-w-bubble min-w-0 flex-col gap-2 px-4 py-3'),
      )}
    >
      {children}
    </div>
  );
}
