import { AppGrid } from '@/components/ui/app-grid';
import { PageSections } from '@/components/ui/page-chrome';
import { Section } from '@/components/ui/section';
import {
  PageShape,
  ShapeBlocks,
  SkeletonFrame,
  WidgetCardBlocks,
} from '@/components/ui/skeleton-block';

export function OverviewLoading() {
  return (
    <SkeletonFrame label="Loading the Overview" variant="overview" layout="report">
      <PageSections>
        <PageShape shape={{ kind: 'figures', count: 4, sub: true }} />
        <Section>
          <ShapeBlocks shape={{ kind: 'table', columns: 6, desktopOnly: 2, rows: 11 }} />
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
    </SkeletonFrame>
  );
}
