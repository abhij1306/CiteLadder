import { ReportPage } from '@/components/templates/report-page';
import { useDataSources } from '@/components/integrations/data-sources';
import { Button } from '@/components/ui/button';
import { ExportAction } from '@/components/ui/export-action';
import { Icon } from '@/components/ui/icon';
import { Notice } from '@/components/ui/notice';
import { ProjectLink } from '@/components/ui/project-link';
import { Plug } from '@/lib/icons';
import { crawlLogsAvailable, useCrawlSources } from '@/lib/ai-traffic/use-crawl-connections';
import { useWorkspaceCapability } from '@/lib/project/project-context';
import { usePageExplorer } from '@/lib/page-explorer/use-page-explorer';
import { pageExplorerFilters } from './page-explorer-controls';
import { PagesTable } from './pages-table';

const PAGE_SOURCES = ['gsc', 'ga4'] as const;

function ConnectSources({
  workspaceId,
  projectId,
}: Readonly<{ workspaceId: string; projectId: string }>) {
  const mayConnect = useWorkspaceCapability('manage_credentials');
  const logs = useCrawlSources(projectId, workspaceId);
  const { loading, error, stale, steps } = useDataSources(workspaceId, projectId, PAGE_SOURCES);
  const connected =
    [...steps.values()].some((step) => step.kind === 'ready') ||
    logs.data?.items.some((source) => source.status === 'active');
  const known = logs.isSuccess && !loading && !error && !stale;
  if (!mayConnect || !known || connected) return null;
  return (
    <Button asChild variant="primary">
      <ProjectLink href="/settings?tab=integrations">
        <Icon icon={Plug} />
        Set up data sources
      </ProjectLink>
    </Button>
  );
}

export function PageExplorerScreen() {
  const model = usePageExplorer();
  const { workspaceId, projectId, exporting, selection } = model;
  const sources = useCrawlSources(projectId, workspaceId);
  const crawlAvailable = sources.data ? crawlLogsAvailable(sources.data) : true;
  return (
    <ReportPage filters={{ filters: pageExplorerFilters({ model, crawlAvailable }) }}>
      {exporting.isError ? (
        <Notice
          kind="mutation"
          error={exporting.error}
          act="export pages"
          onRetry={() => exporting.mutate()}
        />
      ) : null}
      <PagesTable
        workspaceId={workspaceId}
        projectId={projectId}
        filters={model.filters}
        ready={model.ready}
        sort={selection.sort}
        onSort={selection.setSort}
        onClearFilters={model.clear}
        emptyAction={<ConnectSources workspaceId={workspaceId} projectId={projectId} />}
        actions={
          <ExportAction
            scope="table"
            formats={['csv']}
            disabled={!model.ready}
            onExport={async () => {
              await exporting.mutateAsync();
            }}
          />
        }
      />
    </ReportPage>
  );
}
