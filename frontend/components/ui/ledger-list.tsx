import type { ReactNode } from 'react';

import { SectionBleed } from '@/components/ui/section';
import { ClampText } from '@/components/ui/clamp-text';

export function LedgerList({ children }: Readonly<{ children: ReactNode }>) {
  return (
    <SectionBleed as="ul" rows>
      {children}
    </SectionBleed>
  );
}

export function LedgerItem({
  title,
  meta,
  caption,
  links,
}: Readonly<{
  title: ReactNode;
  meta?: ReactNode;
  caption?: ReactNode;
  links?: ReactNode;
}>) {
  return (
    <li className="hover:overlay-hover duration-fast grid min-w-0 gap-1 transition-colors">
      <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <ClampText phoneWrap text="body" box="ledger-label">
          {title}
        </ClampText>
        {meta === undefined ? null : <div className="flex shrink-0 items-center gap-2">{meta}</div>}
      </div>
      {caption === undefined ? null : (
        <ClampText phoneWrap text="caption">
          {caption}
        </ClampText>
      )}
      {links === undefined ? null : (
        <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1">{links}</div>
      )}
    </li>
  );
}
