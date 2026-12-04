import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';

import { ScheduleFields, ScheduleLine, useScheduleDraft } from '@/components/runs/schedule-fields';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/dialog';
import { Icon } from '@/components/ui/icon';
import { Notice } from '@/components/ui/notice';
import { Section, SectionHeader, SectionTitle } from '@/components/ui/section';
import { SettingRows } from '@/components/ui/setting-row';
import { runsMutations } from '@/lib/api/runs';
import { CalendarPlus } from '@/lib/icons';
import type { PromptSet } from '@citeladder/contracts';
import type { ProjectMarket } from '@citeladder/contracts/markets';

export function ScheduleForm({
  scope,
  promptSets,
  markets,
}: Readonly<{
  scope: Readonly<{ workspaceId: string; projectId: string }>;
  promptSets: PromptSet[];
  markets: readonly ProjectMarket[];
}>) {
  const draft = useScheduleDraft(promptSets);
  const [confirming, setConfirming] = useState(false);
  const createMutation = useMutation(runsMutations.createSchedule(scope));
  const createSchedule = () =>
    createMutation.mutate(draft.request, { onSuccess: () => setConfirming(false) });
  const close = () => {
    setConfirming(false);
    createMutation.reset();
  };

  return (
    <Section aria-labelledby="new-schedule-title">
      <SectionHeader
        actions={
          <Button variant="secondary" onClick={() => setConfirming(true)} disabled={!draft.ready}>
            <Icon icon={CalendarPlus} />
            Schedule audit
          </Button>
        }
      >
        <SectionTitle id="new-schedule-title">New schedule</SectionTitle>
      </SectionHeader>
      <SettingRows density="roomy" label="New schedule">
        <ScheduleFields draft={draft} promptSets={promptSets} markets={markets} />
      </SettingRows>
      <ConfirmDialog
        request={
          confirming
            ? {
                question: 'Schedule this audit',
                body: (
                  <ScheduleLine wrap plan={draft.plan} promptSets={promptSets} markets={markets} />
                ),
                confirmLabel: 'Schedule audit',
                onConfirm: createSchedule,
              }
            : null
        }
        pending={createMutation.isPending}
        onCancel={close}
      >
        <Notice
          kind="mutation"
          error={createMutation.error}
          act="schedule the audit"
          onRetry={createSchedule}
        />
      </ConfirmDialog>
    </Section>
  );
}
