import type { ReactNode } from 'react';

import { StatusMark } from '@/components/ui/status-mark';
import {
  DataTable,
  type DataTableColumn,
  type DataTablePager,
  type DataTableState,
} from '@/components/ui/data-table';
import { useServerTablePage } from '@/components/ui/pager';
import { Joined } from '@/components/ui/joined';
import { TableCell, TableCellLines, TableRow } from '@/components/ui/table';
import { TextLink } from '@/components/ui/text-link';
import { useQuery } from '@tanstack/react-query';

import type { Audit, AuditStatus } from '@citeladder/contracts';
import { auditStatusSchema } from '@citeladder/contracts/audits';
import { retainPreviousDataForScope } from '@/lib/api/query-client';
import { runsQueries } from '@/lib/api/runs';
import { useProjectScope } from '@/lib/project/active-project-scope';
import { marketLabel } from '@citeladder/contracts/markets';
import { Play } from '@/lib/icons';
import { formatCount, formatDisplayTimestamp } from '@/lib/format';
import { AUDIT_STATES, countedStatuses, pollAudits, runKind, statusCount } from '@/lib/runs/status';
import { useDisplayTimeZone } from '@/lib/display-timezone';
import { sortUrlCodec, useUrlState, type UrlSort } from '@/lib/navigation/url-state';
import { Text } from '@/components/ui/typography';

const sameLaunch = (audit: Audit, previous: Audit | undefined) =>
  audit.launch_id !== null && previous?.launch_id === audit.launch_id;

const PAGE_KEYS = ['page'] as const;

const SORT_KEYS = ['created', 'requested', 'completed', 'failed'] as const;
type SortKey = (typeof SORT_KEYS)[number];
type Sort = UrlSort<SortKey>;
const SORT_CODEC = sortUrlCodec(SORT_KEYS, { key: 'created', descending: true });

function runsColumns(sort: Sort, onSort: (key: SortKey) => void): DataTableColumn[] {
  const sortable = (key: SortKey) => ({
    active: sort.key === key,
    descending: sort.descending,
    onSort: () => onSort(key),
  });
  return [
    { key: 'run', label: 'Run', kind: 'identity', sort: sortable('created') },
    { key: 'status', label: 'Status', width: 'status' },
    {
      key: 'requested',
      label: 'Requested',
      width: 'figure',
      kind: 'number',
      sort: sortable('requested'),
    },
    {
      key: 'completed',
      label: 'Completed',
      width: 'figure',
      kind: 'number',
      sort: sortable('completed'),
    },
    { key: 'failed', label: 'Failed', width: 'figure', kind: 'number', sort: sortable('failed') },
  ];
}

export type RunsTablePage = Readonly<{
  sort: Sort;
  onSort: (key: SortKey) => void;
  pageSize: number;
  pager: DataTablePager;
  loadingRows?: number;
}>;

export function useRunsPage(statuses: readonly AuditStatus[]) {
  const { workspaceId, projectId } = useProjectScope();
  const [sort, setSort] = useUrlState('sort', SORT_CODEC, { clearKeys: PAGE_KEYS });
  const { page, pageSize, pager } = useServerTablePage(PAGE_KEYS[0]);
  const shownStatuses = statuses.length ? statuses : auditStatusSchema.options;
  const query = useQuery({
    ...runsQueries.list(
      { workspaceId, projectId },
      {
        status: statuses,
        sort: sort.key,
        descending: sort.descending,
        page,
        page_size: pageSize,
      },
    ),
    placeholderData: (data, previous) => {
      const kept = retainPreviousDataForScope(projectId, data, previous);
      if (!kept || String(previous?.queryKey[4].status) === String(statuses)) return kept;
      return { ...kept, items: [], total: statusCount(kept.status_counts, shownStatuses) };
    },
    refetchInterval: (current) => pollAudits(countedStatuses(current.state.data?.status_counts)),
  });
  const onSort = (key: SortKey) =>
    setSort(sort.key === key ? { key, descending: !sort.descending } : { key, descending: true });
  const total = query.data?.total ?? 0;
  const switching = query.isPlaceholderData && query.data?.items.length === 0;
  return {
    query,
    table: {
      loadingRows: switching ? Math.min(pageSize, total) : 0,
      sort,
      onSort,
      pageSize,
      pager: pager({ total, noun: 'runs' }),
    } satisfies RunsTablePage,
  };
}

/**
 * Runs (audits) list table, on the shared `DataTable`.
 *
 * One row per audit: a run-status badge, the requested/completed/failed
 * counts, and the created timestamp (cut to one line, in full on hover). Each
 * row links to the run detail page.
 * A status filter that matches nothing keeps the header and the page's
 * footprint and states the absence inside the table.
 */
export function RunsTable({
  audits,
  table,
  status,
  emptyHeading,
}: Readonly<{
  audits: readonly Audit[];
  table: RunsTablePage;
  status: ReactNode;
  emptyHeading: string;
}>) {
  const timeZone = useDisplayTimeZone();
  const { sort, onSort, pageSize, pager, loadingRows = 0 } = table;
  return (
    <DataTable
      title="All runs"
      actions={
        <Text as="output" variant="caption" box="row">
          {status}
        </Text>
      }
      columns={runsColumns(sort, onSort)}
      pageSize={loadingRows || pageSize}
      state={runsState({ loading: loadingRows > 0, empty: audits.length === 0, emptyHeading })}
      pager={pager}
    >
      {audits.map((audit, index) => (
        <TableRow key={audit.id}>
          <TableCell>
            <TableCellLines
              primary={
                <TextLink href={`/runs/${audit.id}`} underline="hover">
                  <Joined
                    parts={[formatDisplayTimestamp(audit.created_at, timeZone), runKind(audit)]}
                  />
                </TextLink>
              }
              secondary={runCaption({
                audit,
                launchAbove: sort.key === 'created' && sameLaunch(audit, audits[index - 1]),
              })}
            />
          </TableCell>
          <TableCell>
            <StatusMark variant="run-status" value={AUDIT_STATES[audit.status].badge}>
              {AUDIT_STATES[audit.status].label}
            </StatusMark>
          </TableCell>
          <TableCell numeric>{formatCount(audit.requested_count)}</TableCell>
          <TableCell numeric>{formatCount(audit.completed_count)}</TableCell>
          <TableCell numeric>{formatCount(audit.failed_count)}</TableCell>
        </TableRow>
      ))}
    </DataTable>
  );
}

function runsState({
  loading,
  empty,
  emptyHeading,
}: Readonly<{ loading: boolean; empty: boolean; emptyHeading: string }>):
  | DataTableState
  | undefined {
  if (loading) return { kind: 'loading', label: 'Loading runs…' };
  if (!empty) return undefined;
  return { kind: 'empty', headingLevel: 3, icon: Play, heading: emptyHeading };
}

function runCaption({ audit, launchAbove }: Readonly<{ audit: Audit; launchAbove: boolean }>) {
  return [
    audit.market.id === null ? '' : marketLabel(audit.market),
    launchAbove ? 'Same launch as above' : '',
  ];
}
