import type { ReactNode } from 'react';

import { PageSections } from '@/components/ui/page-chrome';
import { RecordBody } from '@/components/ui/record-chrome';

import { PageFrame, type PageFrameSlots } from './page-frame';

export function RecordPage({
  busy,
  identity,
  children,
  ...slots
}: PageFrameSlots &
  Readonly<{
    busy?: boolean;
    identity?: ReactNode;
    children: ReactNode;
  }>) {
  return (
    <PageFrame {...slots}>
      <RecordBody busy={busy}>
        <PageSections>
          {identity}
          {children}
        </PageSections>
      </RecordBody>
    </PageFrame>
  );
}
