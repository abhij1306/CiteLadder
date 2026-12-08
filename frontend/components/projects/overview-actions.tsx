import type { Opportunity } from '@citeladder/contracts';

import { LinkRow, LinkRows } from '@/components/ui/link-rows';
import { Section, SectionHeader, SectionTitle } from '@/components/ui/section';
import { StateBlock } from '@/components/ui/state-block';
import { StatusMark } from '@/components/ui/status-mark';
import { TextLink } from '@/components/ui/text-link';
import { ArrowRight } from '@/lib/icons';
import { severityLabel, severityPriority } from '@/lib/site-health/issues';

export function OverviewActions({ actions }: Readonly<{ actions: readonly Opportunity[] }>) {
  return (
    <Section aria-labelledby="overview-actions">
      <SectionHeader
        actions={
          <TextLink text="link" href="/actions" underline="hover" box="go">
            Open Actions
          </TextLink>
        }
      >
        <SectionTitle id="overview-actions">Top actions</SectionTitle>
      </SectionHeader>
      {actions.length ? (
        <LinkRows label="Top actions">
          {actions.map((action) => (
            <LinkRow
              key={action.id}
              href={action.action_id ? `/actions/${action.action_id}` : '/actions'}
              name={action.target_label ?? action.title}
              facts={[
                null,
                <StatusMark
                  key="priority"
                  variant="priority"
                  value={severityPriority(action.severity)}
                >
                  {severityLabel(action.severity)}
                </StatusMark>,
              ]}
            />
          ))}
        </LinkRows>
      ) : (
        <StateBlock kind="empty" icon={ArrowRight} heading="No open actions" />
      )}
    </Section>
  );
}
