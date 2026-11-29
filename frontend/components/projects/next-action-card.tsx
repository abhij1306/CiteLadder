import type { ReactNode } from 'react';

import { ACTIONS } from '@/components/ui/actions';
import { DisplayTime } from '@/components/ui/display-time';
import { Stack } from '@/components/ui/layout';
import { SectionContent } from '@/components/ui/section';
import { Text } from '@/components/ui/typography';
import { pluralCount } from '@/lib/format';
import type { CommandCenter } from '@citeladder/contracts';

import { ActionFacts } from './dashboard-primitives';
import { WidgetFrame } from './widget-frame';

const NEXT_ACTION_LINK: Record<CommandCenter['next_action']['kind'], string> = {
  opportunity: ACTIONS.openAction.label,
  connect: 'Open Integrations',
  crawl: 'Open Site health',
  configure_prompts: ACTIONS.addPrompts.label,
  audit: 'Open Runs',
  audit_running: 'View progress',
  monitor: 'View trends',
};

function nextActionEvidence(data: CommandCenter): ReactNode {
  const step = data.next_action;
  switch (step.kind) {
    case 'opportunity': {
      const action = data.actions.find((item) => item.id === step.opportunity_id);
      return action ? <ActionFacts action={action} /> : null;
    }
    case 'audit':
    case 'audit_running':
      return (
        <Text as="p" variant="caption">
          {pluralCount(data.active_prompt_count, 'active prompt')} to measure
        </Text>
      );
    case 'crawl':
      return captionOrNull(data.loop.analyzed.limitations[0]);
    case 'connect':
      return captionOrNull(data.loop.connected.limitations[0]);
    case 'monitor':
      return data.measurement ? (
        <Text as="p" variant="caption">
          Last run <DisplayTime value={data.measurement.completed_at} />
        </Text>
      ) : null;
    case 'configure_prompts':
      return null;
    default:
      return step.kind satisfies never;
  }
}

function captionOrNull(text: string | undefined) {
  return text ? (
    <Text as="p" variant="caption">
      {text}
    </Text>
  ) : null;
}

export function NextAction({ data }: Readonly<{ data: CommandCenter }>) {
  const step = data.next_action;
  const listOnly = step.kind === 'opportunity' && step.href === '/actions';
  return (
    <WidgetFrame
      id="next-action"
      title="Next action"
      link={{
        href: step.href,
        label: listOnly ? 'Open Actions' : NEXT_ACTION_LINK[step.kind],
      }}
    >
      <SectionContent>
        <Stack gap="item">
          <Text as="p" variant="label">
            {step.title}
          </Text>
          {nextActionEvidence(data)}
        </Stack>
      </SectionContent>
    </WidgetFrame>
  );
}
