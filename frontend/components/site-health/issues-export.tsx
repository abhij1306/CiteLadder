import { ExportAction } from '@/components/ui/export-action';
import type { IssueExportParams } from '@/lib/api/site-health';
import { SELECTED_EXPORT_MAX } from '@/lib/config/site-health';
import { downloadCrawlExport } from '@/lib/site-health/download';

export function IssuesExport({
  workspaceId,
  crawlId,
  filters,
}: Readonly<{ workspaceId: string; crawlId: string; filters: IssueExportParams }>) {
  return (
    <ExportAction
      scope="table"
      formats={['csv', 'md']}
      onExport={(format) =>
        downloadCrawlExport({ crawlId, format, view: 'issues', filters }, { workspaceId })
      }
    />
  );
}

export function IssuePagesExport({
  workspaceId,
  crawlId,
  groupId,
  selected,
}: Readonly<{
  workspaceId: string;
  crawlId: string;
  groupId: string;
  selected?: readonly string[];
}>) {
  const only = selected?.length ? { site_url_ids: selected.join(',') } : {};
  return (
    <ExportAction
      scope="table"
      formats={['csv']}
      label={selected?.length ? 'Export selected' : undefined}
      disabled={(selected?.length ?? 0) > SELECTED_EXPORT_MAX}
      onExport={(format) =>
        downloadCrawlExport(
          { crawlId, format, view: 'issue', filters: { group_id: groupId, ...only } },
          { workspaceId },
        )
      }
    />
  );
}
