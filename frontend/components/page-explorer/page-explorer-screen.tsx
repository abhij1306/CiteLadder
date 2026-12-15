import { ReportPage } from '@/components/templates/report-page';
import { ExportAction } from '@/components/ui/export-action';
import { Notice } from '@/components/ui/notice';
import { crawlLogsAvailable, useCrawlSources } from '@/lib/ai-traffic/use-crawl-connections';
import { usePageExplorer } from '@/lib/page-explorer/use-page-explorer';
import { pageExplorerFilters } from './page-explorer-controls';
import { PagesTable } from './pages-table';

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
        sort={selection.sort}
        onSort={selection.setSort}
        onClearFilters={model.clear}
        actions={
          <ExportAction
            scope="table"
            formats={['csv']}
            onExport={async () => {
              await exporting.mutateAsync();
            }}
          />
        }
      />
    </ReportPage>
  );
}
