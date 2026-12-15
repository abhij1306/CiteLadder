import type { ReactNode } from 'react';

import { wellClasses } from '@/components/ui/slip';
import { textRoleClass } from '@/components/ui/text-role';
import { cn } from '@/lib/utils';

export function CodeWell({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <pre
      className={wellClasses(
        cn(textRoleClass('code'), 'overflow-x-auto break-all whitespace-pre-wrap'),
      )}
    >
      {children}
    </pre>
  );
}

export function TextWell({ children }: Readonly<{ children: ReactNode }>) {
  return <p className={wellClasses(textRoleClass('plain'))}>{children}</p>;
}

export function AnchorMark({ children }: Readonly<{ children: ReactNode }>) {
  return <mark className="bg-accent-wash text-accent-text rounded-mark px-0.5">{children}</mark>;
}
