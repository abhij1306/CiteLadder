import type { ReactNode } from 'react';

import { Inline, Stack } from '@/components/ui/layout';
import { ProgressMeter } from '@/components/ui/progress-meter';
import { Section } from '@/components/ui/section';
import { Spinner } from '@/components/ui/spinner';
import { textRoleClass } from '@/components/ui/text-role';
import { cn } from '@/lib/utils';

type WorkMeter = Readonly<{ label: string; value: number }>;

export function WorkProgress({
  label,
  narration,
  meter,
  action,
  children,
}: Readonly<{
  label: string;
  narration: string;
  meter?: WorkMeter | null;
  action?: ReactNode;
  children?: ReactNode;
}>) {
  return (
    <Section aria-label={label}>
      <Stack gap="item">
        <Inline wrap justify="between">
          <Inline>
            <Spinner />
            <span className={cn(textRoleClass('plain'), 'min-w-0')} aria-live="polite">
              {narration}
            </span>
          </Inline>
          {action}
        </Inline>
        {meter ? <ProgressMeter label={meter.label} value={meter.value} /> : null}
        {children}
      </Stack>
    </Section>
  );
}

export function countMeter({
  done,
  total,
  label,
}: Readonly<{ done: number; total: number; label: string }>): WorkMeter | null {
  return total > 0 ? { label, value: Math.min(100, (done / total) * 100) } : null;
}
