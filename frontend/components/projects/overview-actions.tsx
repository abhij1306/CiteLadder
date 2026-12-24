import type { Opportunity } from '@citeladder/contracts';

import { LinkRow, LinkRows } from '@/components/ui/link-rows';
import { Section, SectionHeader, SectionTitle } from '@/components/ui/section';
import { StateBlock } from '@/components/ui/state-block';
import { StatusMark } from '@/components/ui/status-mark';
import { actionTarget } from '@/lib/agent/action-title';
import { ArrowRight } from '@/lib/icons';
import { severityLabel, severityPriority } from '@/lib/site-health/issues';
import { QuietLink } from '@/components/ui/actions';

export function OverviewActions({ actions }: Readonly<{ actions: readonly Opportunity[] }>) {
  return (
    <Section aria-labelledby="overview-actions">
      <SectionHeader actions={<QuietLink href="/actions">Open Actions</QuietLink>}>
        <SectionTitle id="overview-actions">Top actions</SectionTitle>
      </SectionHeader>
      {actions.length ? (
        <LinkRows label="Top actions">
          {actions.map((action) => (
            <LinkRow
              key={action.id}
              href={action.action_id ? `/actions/${action.action_id}` : '/actions'}
              name={
                action.target_label === null
                  ? action.title
                  : actionTarget({ target_label: action.target_label })
              }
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
