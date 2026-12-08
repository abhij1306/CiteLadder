import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';

import {
  ownedByFeature,
  ScheduleFields,
  ScheduleLine,
  useScheduleDraft,
} from '@/components/runs/schedule-fields';
import { Absence } from '@/components/ui/absence';
import { Button, IconButton } from '@/components/ui/button';
import { ClampText } from '@/components/ui/clamp-text';
import { ConfirmDialog, Dialog } from '@/components/ui/dialog';
import { DisplayTime } from '@/components/ui/display-time';
import { Icon } from '@/components/ui/icon';
import { Inline, Stack } from '@/components/ui/layout';
import { Menu, MenuContent, MenuItem, MenuTrigger } from '@/components/ui/menu';
import { Notice } from '@/components/ui/notice';
import { StatusMark } from '@/components/ui/status-mark';
import { runsMutations } from '@/lib/api/runs';
import { MoreHorizontal, Pause, Pencil, Play, Trash2 } from '@/lib/icons';
import { schedulePauseReason } from '@/lib/runs/status';
import type { AuditSchedule, PromptSet } from '@citeladder/contracts';
import type { ProjectMarket } from '@citeladder/contracts/markets';

type Scope = Readonly<{ workspaceId: string; projectId: string }>;

const finishedOnce = (schedule: AuditSchedule) =>
  schedule.cadence === 'one_time' && !schedule.next_run_at && !schedule.failure_count;

function ScheduleStatus({ schedule }: Readonly<{ schedule: AuditSchedule }>) {
  if (schedule.enabled) {
    return (
      <>
        Next run{' '}
        {schedule.next_run_at ? (
          <DisplayTime value={schedule.next_run_at} />
        ) : (
          <Absence state="not_set" />
        )}
      </>
    );
  }
  if (finishedOnce(schedule)) return 'Ran once';
  const reason = schedule.failure_count ? schedulePauseReason(schedule.last_error) : '';
  return (
    <Inline as="span" gap="item">
      <StatusMark variant="run-status" value="paused">
        Paused
      </StatusMark>
      {reason ? <span>{reason.charAt(0).toUpperCase() + reason.slice(1)}</span> : null}
    </Inline>
  );
}

type Opened = 'edit' | 'delete' | null;

export function ScheduleRow({
  scope,
  schedule,
  promptSets,
  markets,
  canWrite,
}: Readonly<{
  scope: Scope;
  schedule: AuditSchedule;
  promptSets: PromptSet[];
  markets: readonly ProjectMarket[];
  canWrite: boolean;
}>) {
  const [opened, setOpened] = useState<Opened>(null);
  const toggle = useMutation(runsMutations.updateSchedule(scope, schedule.id));
  const resumable = !schedule.enabled && !finishedOnce(schedule);
  const setEnabled = (enabled: boolean) => toggle.mutate({ enabled });
  return (
    <Inline as="li" gap="loose">
      <Stack gap="tight" box="fill">
        <ScheduleLine plan={schedule} promptSets={promptSets} markets={markets} />
        <ClampText phoneWrap text="caption">
          <ScheduleStatus schedule={schedule} />
        </ClampText>
        <Notice
          kind="mutation"
          error={toggle.error}
          act={schedule.enabled ? 'pause the schedule' : 'resume the schedule'}
          onRetry={() => toggle.variables && toggle.mutate(toggle.variables)}
        />
      </Stack>
      {canWrite && resumable ? (
        <Button variant="secondary" pending={toggle.isPending} onClick={() => setEnabled(true)}>
          <Icon icon={Play} />
          Resume
        </Button>
      ) : null}
      {canWrite ? (
        <Menu>
          <MenuTrigger asChild>
            <IconButton icon={MoreHorizontal} label="Schedule actions" tooltip={false} />
          </MenuTrigger>
          <MenuContent align="end">
            {ownedByFeature(schedule.audit_scope) ? null : (
              <MenuItem icon={<Icon icon={Pencil} />} onSelect={() => setOpened('edit')}>
                Edit
              </MenuItem>
            )}
            {schedule.enabled ? (
              <MenuItem icon={<Icon icon={Pause} />} onSelect={() => setEnabled(false)}>
                Pause
              </MenuItem>
            ) : null}
            <MenuItem danger icon={<Icon icon={Trash2} />} onSelect={() => setOpened('delete')}>
              Delete
            </MenuItem>
          </MenuContent>
        </Menu>
      ) : null}
      {opened === 'edit' ? (
        <EditDialog
          scope={scope}
          schedule={schedule}
          promptSets={promptSets}
          markets={markets}
          onClose={() => setOpened(null)}
        />
      ) : null}
      <DeleteDialog
        scope={scope}
        schedule={schedule}
        open={opened === 'delete'}
        onClose={() => setOpened(null)}
      />
    </Inline>
  );
}

function EditDialog({
  scope,
  schedule,
  promptSets,
  markets,
  onClose,
}: Readonly<{
  scope: Scope;
  schedule: AuditSchedule;
  promptSets: PromptSet[];
  markets: readonly ProjectMarket[];
  onClose: () => void;
}>) {
  const draft = useScheduleDraft(promptSets, schedule);
  const save = useMutation(runsMutations.updateSchedule(scope, schedule.id));
  const submit = () => save.mutate(draft.request, { onSuccess: onClose });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Edit schedule"
      width="detail"
      footer={
        <>
          <Button variant="quiet" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            disabled={!draft.ready}
            pending={save.isPending}
            pendingLabel="Saving…"
            onClick={submit}
          >
            Save
          </Button>
        </>
      }
    >
      <Stack>
        <ScheduleFields draft={draft} promptSets={promptSets} markets={markets} />
        <Notice kind="mutation" error={save.error} act="save the schedule" onRetry={submit} />
      </Stack>
    </Dialog>
  );
}

function DeleteDialog({
  scope,
  schedule,
  open,
  onClose,
}: Readonly<{ scope: Scope; schedule: AuditSchedule; open: boolean; onClose: () => void }>) {
  const remove = useMutation(runsMutations.deleteSchedule(scope, schedule.id));
  const confirm = () => remove.mutate(undefined, { onSuccess: onClose });
  return (
    <ConfirmDialog
      request={
        open
          ? {
              question: 'Delete this schedule',
              body: 'Audits it already launched are kept.',
              confirmLabel: 'Delete schedule',
              destructive: true,
              onConfirm: confirm,
            }
          : null
      }
      pending={remove.isPending}
      onCancel={() => {
        remove.reset();
        onClose();
      }}
    >
      <Notice kind="mutation" error={remove.error} act="delete the schedule" onRetry={confirm} />
    </ConfirmDialog>
  );
}
