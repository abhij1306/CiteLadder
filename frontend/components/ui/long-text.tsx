import { useState } from 'react';

import { ExpandToggle } from '@/components/ui/expand-toggle';
import { formatCount } from '@/lib/format';
import { cn } from '@/lib/utils';

const LONG_CHARS = 320;
const LONG_LINES = 6;

const isLong = (text: string) =>
  text.length > LONG_CHARS || text.split('\n', LONG_LINES + 1).length > LONG_LINES;

export function LongText({ children }: Readonly<{ children: string }>) {
  const [open, setOpen] = useState(false);
  const long = isLong(children);
  return (
    <>
      <span
        className={cn(
          'wrap-anywhere whitespace-pre-wrap',
          long && !open ? 'line-clamp-4' : 'block',
        )}
      >
        {children}
      </span>
      {long ? (
        <ExpandToggle open={open} onToggle={() => setOpen(!open)}>
          {open ? 'Show less' : `Show all ${formatCount(children.length)} characters`}
        </ExpandToggle>
      ) : null}
    </>
  );
}
