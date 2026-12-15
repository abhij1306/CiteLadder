import type { ReactNode } from 'react';

import { ReportPage } from '@/components/templates/report-page';
import { Section, SectionBleed, SectionHeader, SectionTitle } from '@/components/ui/section';
import {
  ShapeBlocks,
  ShapeSkeleton,
  SkeletonBlock,
  SkeletonFrame,
} from '@/components/ui/skeleton-block';

export function PerformanceLoading({ actions }: Readonly<{ actions?: ReactNode }>) {
  return (
    <ReportPage
      actions={actions}
      filters={{ view: <SkeletonBlock height="control" width="64-phone-band" shape="control" /> }}
    >
      <Section aria-labelledby="performance-search-console-loading">
        <SectionHeader>
          <SectionTitle id="performance-search-console-loading">Google Search</SectionTitle>
        </SectionHeader>
        <SkeletonFrame label="Loading performance" variant="figures">
          <SectionBleed>
            <ShapeBlocks shape={{ kind: 'figures', count: 4 }} />
          </SectionBleed>
        </SkeletonFrame>
        <ShapeSkeleton label="Loading" shape={{ kind: 'chart', height: 'md' }} />
      </Section>
    </ReportPage>
  );
}
