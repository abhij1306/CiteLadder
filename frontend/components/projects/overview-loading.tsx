import { AppGrid } from '@/components/ui/app-grid';
import { PageSections } from '@/components/ui/page-chrome';
import { Section } from '@/components/ui/section';
import {
  FigureBlocks,
  ReportSkeletonFrame,
  TableBlocks,
  WidgetCardBlocks,
} from '@/components/ui/skeleton-block';

export function OverviewLoading() {
  return (
    <ReportSkeletonFrame label="Loading the Overview" variant="overview">
      <PageSections>
        <Section>
          <FigureBlocks count={4} />
        </Section>
        <Section>
          <TableBlocks columns={6} desktopOnly={2} rows={9} />
        </Section>
        <AppGrid layout="halves">
          <Section>
            <WidgetCardBlocks shape={{ kind: 'facts', rows: 6 }} />
          </Section>
          <Section>
            <WidgetCardBlocks shape={{ kind: 'list', rows: 6 }} />
          </Section>
        </AppGrid>
      </PageSections>
    </ReportSkeletonFrame>
  );
}
