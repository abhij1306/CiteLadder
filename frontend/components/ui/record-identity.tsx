import type { ReactNode } from 'react';

import { IMAGE_BOX } from '@/components/ui/product-image';
import { Section } from '@/components/ui/section';
import { SkeletonBlock, SkeletonFrame } from '@/components/ui/skeleton-block';
import { cn } from '@/lib/utils';
import './record-identity.css';

export function RecordIdentity({
  label,
  media,
  lead,
  body,
  facts,
}: Readonly<{
  label?: string;
  media?: ReactNode;
  lead: ReactNode;
  body?: ReactNode;
  facts?: ReactNode;
}>) {
  return (
    <Section aria-label={label}>
      <div data-record-identity="">
        <div data-identity-media="">{media}</div>
        <div data-identity-lead="" className="min-w-0">
          {lead}
        </div>
        <div data-identity-body="" className="min-w-0">
          {body}
        </div>
        <div data-identity-facts="" className="min-w-0">
          {facts}
        </div>
      </div>
    </Section>
  );
}

const BODY_LINES = ['full', '4/5', 'full', '4/5', '3/5'] as const;
const FACT_LINES = ['4/5', '3/5', '3/5', '4/5', 'full'] as const;

function Lines({
  widths,
  spaced = false,
}: Readonly<{ widths: readonly ('full' | '4/5' | '3/5')[]; spaced?: boolean }>) {
  return (
    <span className={cn('grid', spaced && 'gap-2')}>
      {widths.map((width, line) => (
        <span key={line} className="text-body flex h-lh items-center">
          <SkeletonBlock height="4" width={width} />
        </span>
      ))}
    </span>
  );
}

export function RecordIdentityLoading({ label }: Readonly<{ label: string }>) {
  return (
    <SkeletonFrame label={label} variant="identity">
      <RecordIdentity
        media={
          <span aria-hidden className={cn('bg-well rounded-control block', IMAGE_BOX.record)} />
        }
        lead={<Lines widths={['3/5']} />}
        body={<Lines widths={BODY_LINES} />}
        facts={<Lines widths={FACT_LINES} spaced />}
      />
    </SkeletonFrame>
  );
}
