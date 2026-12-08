import type { RankTracking } from '@citeladder/contracts/rank-tracking';

import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import { Pressable } from '@/components/ui/pressable';
import { TableCell, TableRow } from '@/components/ui/table';
import { TextLink } from '@/components/ui/text-link';
import { useTableSort } from '@/components/ui/table-sort';

import {
  DEVICE_LABELS,
  RankAio,
  RankChange,
  RankChecked,
  RankLeader,
  RankPosition,
} from './rank-cells';

const COLUMNS = [
  { key: 'keyword', label: 'Keyword', kind: 'identity' },
  { key: 'market', label: 'Market', width: 'category' },
  { key: 'device', label: 'Device', width: 'status', priority: 'low' },
  { key: 'position', label: 'Position', kind: 'number', width: 'metric' },
  { key: 'change', label: 'Change', kind: 'number', width: 'metric' },
  { key: 'aio', label: 'AI Overview', kind: 'status', width: 'category' },
  { key: 'leader', label: 'Top competitor', width: 'name', priority: 'low' },
  { key: 'checked', label: 'Checked', kind: 'date' },
] as const satisfies readonly DataTableColumn[];

type Keyword = RankTracking['keywords'][number];

const SORT_BY = {
  keyword: (row: Keyword) => row.keyword,
  market: (row: Keyword) => row.market.label,
  position: (row: Keyword) => (row.latest.kind === 'observed' ? row.latest.position : null),
  checked: (row: Keyword) =>
    row.latest.kind === 'not_run' ? null : Date.parse(row.latest.checked_at),
};

export function RankKeywordTable({
  data,
  onOpen,
}: Readonly<{ data: RankTracking; onOpen: (keywordId: string) => void }>) {
  const sorted = useTableSort(data.keywords, SORT_BY);
  return (
    <DataTable paging={{ noun: 'keywords' }} title="Keywords" columns={sorted.columns(COLUMNS)}>
      {sorted.rows.map((row) => (
        <TableRow key={row.id} onOpen={() => onOpen(row.id)}>
          <TableCell>
            <TextLink asChild underline="hover">
              <Pressable
                aria-haspopup="dialog"
                onClick={(event) => {
                  event.stopPropagation();
                  onOpen(row.id);
                }}
                box="target-shrink"
              >
                {row.keyword}
              </Pressable>
            </TextLink>
          </TableCell>
          <TableCell>{row.market.label}</TableCell>
          <TableCell>{DEVICE_LABELS[row.device]}</TableCell>
          <TableCell numeric>
            <RankPosition check={row.latest} />
          </TableCell>
          <TableCell numeric>
            <RankChange row={row} />
          </TableCell>
          <TableCell>
            <RankAio check={row.latest} />
          </TableCell>
          <TableCell>
            <RankLeader check={row.latest} />
          </TableCell>
          <TableCell>
            <RankChecked check={row.latest} />
          </TableCell>
        </TableRow>
      ))}
    </DataTable>
  );
}
