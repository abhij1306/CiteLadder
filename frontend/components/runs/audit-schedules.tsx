import { useQuery } from '@tanstack/react-query';

import { ScheduleForm } from '@/components/runs/schedule-form';
import { ScheduleRow } from '@/components/runs/schedule-row';
import { Notice, readErrorProps } from '@/components/ui/notice';
import { SectionBleed, TitledSection } from '@/components/ui/section';
import { StateBlock } from '@/components/ui/state-block';
import { runsQueries } from '@/lib/api/runs';
import { useProjectScope } from '@/lib/project/active-project-scope';
import { useWorkspaceCapability } from '@/lib/project/project-context';
import { useProjectMarkets } from '@/lib/project/use-project-markets';
import type { PromptSet } from '@citeladder/contracts';

export function AuditSchedules({
  projectId,
  promptSets,
}: Readonly<{ projectId: string; promptSets: PromptSet[] }>) {
  const { workspaceId } = useProjectScope();
  return (
    <WorkspaceSchedules workspaceId={workspaceId} projectId={projectId} promptSets={promptSets} />
  );
}

function WorkspaceSchedules({
  workspaceId,
  projectId,
  promptSets,
}: Readonly<{
  workspaceId: string;
  projectId: string;
  promptSets: PromptSet[];
}>) {
  const scope = { workspaceId, projectId };
  const schedulesQuery = useQuery(runsQueries.schedules(scope));
  const markets = useProjectMarkets(projectId, workspaceId);
  const canWrite = useWorkspaceCapability('write');

  return (
    <>
      <TitledSection title="Scheduled audits">
        {schedulesQuery.isError ? (
          <Notice
            kind="read"
            {...readErrorProps(schedulesQuery)}
            title="Couldn't load the scheduled runs"
            fallback="The request failed or timed out."
          />
        ) : null}
        {schedulesQuery.isPending ? (
          <StateBlock
            kind="loading"
            label="Loading scheduled audits…"
            shape={{ kind: 'list', rows: 1 }}
          />
        ) : null}
        {schedulesQuery.data?.length ? (
          <SectionBleed as="ul" rows>
            {schedulesQuery.data.map((schedule) => (
              <ScheduleRow
                key={schedule.id}
                scope={scope}
                schedule={schedule}
                promptSets={promptSets}
                markets={markets}
                canWrite={canWrite}
              />
            ))}
          </SectionBleed>
        ) : null}
        {schedulesQuery.isSuccess && schedulesQuery.data.length === 0 ? (
          <StateBlock kind="empty" inline message="No scheduled audits yet." />
        ) : null}
      </TitledSection>
      {canWrite ? <ScheduleForm scope={scope} promptSets={promptSets} markets={markets} /> : null}
    </>
  );
}
