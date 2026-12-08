import { useContext } from 'react';

import { isMetaSuggestionRule } from '@citeladder/contracts';

import {
  CurrentText,
  LEAD_COLUMNS,
  LeadCells,
  METRIC_COLUMNS,
  MetricCells,
  useAffectedPages,
  type PageSelection,
  type TableScope,
} from '@/components/site-health/issue-url-cells';
import { IssuePagesExport } from '@/components/site-health/issues-export';
import { IssueSuggestionTable } from '@/components/site-health/issue-suggestion-table';
import { PageOpenContext } from '@/components/site-health/page-open-context';
import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import { TableCell, TableRow } from '@/components/ui/table';

const COLUMNS: readonly DataTableColumn[] = [
  ...LEAD_COLUMNS,
  { key: 'title', label: 'Title', priority: 'low' },
  ...METRIC_COLUMNS,
];

export function IssueUrlTable(props: TableScope & Readonly<{ selection?: PageSelection }>) {
  const { ruleId } = props;
  if (isMetaSuggestionRule(ruleId)) return <IssueSuggestionTable {...props} rule={ruleId} />;
  return <PlainIssueTable {...props} />;
}

function PlainIssueTable(scope: TableScope) {
  const { workspaceId, crawlId, groupId } = scope;
  const openPage = useContext(PageOpenContext);
  const { rows, table, origin, filters } = useAffectedPages(scope);
  return (
    <DataTable
      title="Affected pages"
      columns={COLUMNS}
      toolbar={{
        ...filters(),
        actions: <IssuePagesExport workspaceId={workspaceId} crawlId={crawlId} groupId={groupId} />,
      }}
      {...table}
    >
      {rows.map((row) => (
        <TableRow
          key={row.site_url_id}
          onOpen={() => openPage?.({ crawlId: row.crawl_id, siteUrlId: row.site_url_id })}
        >
          <LeadCells row={row} origin={origin} />
          <TableCell>
            <CurrentText text={row.title} />
          </TableCell>
          <MetricCells row={row} />
        </TableRow>
      ))}
    </DataTable>
  );
}
