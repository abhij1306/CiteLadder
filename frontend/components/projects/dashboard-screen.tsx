import { isUnread, StaleNotice } from '@/components/ui/retained-read';
import { useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';

import { ReportPage } from '@/components/templates/report-page';
import { AppGrid } from '@/components/ui/app-grid';
import { Notice, readErrorProps } from '@/components/ui/notice';
import { StateBlock } from '@/components/ui/state-block';
import { projectKnowledgeQueries } from '@/lib/api/project-knowledge';
import type { CommandCenter, Project } from '@citeladder/contracts';
import { channelRows, liveCount } from '@/lib/overview/channels';
import { useOverviewReads } from '@/lib/overview/overview-queries';
import { useProjectScope } from '@/lib/project/active-project-scope';

import { DashboardActions } from './dashboard-sections';
import { OverviewActions } from './overview-actions';
import { OverviewChannels } from './overview-channels';
import { OverviewLoading } from './overview-loading';
import { OverviewMetrics } from './overview-metrics';
import { OverviewTopics } from './overview-topics';
import { useOverviewDownload } from './use-overview-download';

export function DashboardScreen({
  onEditProject,
}: Readonly<{ onEditProject?: (project: Project) => void }> = {}) {
  const { workspaceId, projectId, project } = useProjectScope();
  const commandCenter = useQuery(projectKnowledgeQueries.commandCenter({ workspaceId, projectId }));
  const reads = useOverviewReads(project);

  if (commandCenter.isLoading)
    return (
      <ReportPage>
        <OverviewLoading />
      </ReportPage>
    );
  if (isUnread(commandCenter) || !commandCenter.data)
    return (
      <ReportPage>
        <StateBlock
          kind="error"
          {...readErrorProps(commandCenter)}
          title="Couldn't load the Overview"
          fallback="The Overview's figures could not be loaded."
        />
      </ReportPage>
    );

  return (
    <DashboardData
      data={commandCenter.data}
      stale={<StaleNotice read={commandCenter} subject="the Overview" />}
      reads={reads}
      activeProject={project}
      onEditProject={onEditProject}
    />
  );
}

function DashboardData({
  data,
  stale,
  reads,
  activeProject,
  onEditProject,
}: Readonly<{
  data: CommandCenter;
  stale: ReactNode;
  reads: ReturnType<typeof useOverviewReads>;
  activeProject: Project;
  onEditProject?: (project: Project) => void;
}>) {
  const download = useOverviewDownload(activeProject);
  const rows = channelRows({ data, ...reads.channels });
  const brand = data.project.brand_name || data.project.name;
  return (
    <ReportPage
      actions={
        <DashboardActions
          activeProject={activeProject}
          onEditProject={onEditProject}
          downloading={download.downloading}
          onDownload={download.download}
          launch={Boolean(data.measurement)}
        />
      }
    >
      {stale}
      {download.failed ? (
        <Notice tone="negative">The report could not be downloaded. Try again.</Notice>
      ) : null}
      <OverviewMetrics
        data={data}
        visibility={reads.channels.visibility}
        site={reads.channels.site}
        live={liveCount(rows)}
        channels={rows.length}
      />
      <OverviewChannels brand={brand} rows={rows} />
      <AppGrid layout="halves">
        <OverviewTopics topics={reads.topics} measuredAt={data.measurement?.completed_at ?? null} />
        <OverviewActions actions={data.actions} />
      </AppGrid>
    </ReportPage>
  );
}
