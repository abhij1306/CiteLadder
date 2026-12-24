import { useRef, useState } from 'react';

import { useCut } from '@/components/ui/clamp-text';
import { ExpandToggle } from '@/components/ui/expand-toggle';
import { isTextCut } from '@/components/ui/tooltip';
import { textRoleClass } from '@/components/ui/text-role';
import { cn } from '@/lib/utils';

const isCutWhenClosed = (node: HTMLElement) => node.dataset.open !== undefined || isTextCut(node);

export function FullText({ children, more }: Readonly<{ children: string; more: string }>) {
  const ref = useRef<HTMLParagraphElement>(null);
  const [open, setOpen] = useState(false);
  const cut = useCut(ref, isCutWhenClosed);
  return (
    <div className="gap-compact grid min-w-0 justify-items-start">
      {cut ? (
        <ExpandToggle open={open} onToggle={() => setOpen(!open)}>
          {open ? 'Show less' : more}
        </ExpandToggle>
      ) : null}
      <p
        ref={ref}
        data-open={open ? '' : undefined}
        className={cn(
          textRoleClass('body'),
          'max-w-prose wrap-anywhere whitespace-pre-line',
          !open && 'line-clamp-10',
        )}
      >
        {children}
      </p>
    </div>
  );
}
