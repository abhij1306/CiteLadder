import { AppGrid } from '@/components/ui/app-grid';
import { Section } from '@/components/ui/section';
import { SkeletonFrame, WidgetCardBlocks } from '@/components/ui/skeleton-block';

const GROUPS = [0, 1, 2, 3];

export function SkillsLoading() {
  return (
    <SkeletonFrame label="Loading skills…" variant="skills">
      <AppGrid layout="pair">
        {GROUPS.map((group) => (
          <Section key={group}>
            <WidgetCardBlocks shape={{ kind: 'list', rows: 4 }} />
          </Section>
        ))}
      </AppGrid>
    </SkeletonFrame>
  );
}
