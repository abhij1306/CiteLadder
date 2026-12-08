import type { ReactNode } from 'react';

import {
  DataTable,
  type DataTableColumn,
  type DataTableSelection,
} from '@/components/ui/data-table';
import { Inline } from '@/components/ui/layout';
import { CellMeter } from '@/components/ui/meter';
import { TableCell, TableRow, TableSelectCell } from '@/components/ui/table';
import type {
  WebAnalyticsBreakdown,
  WebAnalyticsBreakdownKind,
  WebAnalyticsRow,
} from '@/lib/api/web-analytics';
import { absent, formatCount, formatPercent, type Formatted } from '@/lib/format';
import { SearchX } from '@/lib/icons';
import { BREAKDOWN_LABELS } from '@/lib/web-analytics/views';

export type RowPicker = Readonly<{
  picked: ReadonlySet<string>;
  chartable: ReadonlySet<string>;
  limit: number;
  onChange: (next: ReadonlySet<string>) => void;
}>;

function pickerSelection(picker: RowPicker, rows: readonly WebAnalyticsRow[]): DataTableSelection {
  const shown = rows.filter((row) => picker.picked.has(row.key)).length;
  let all: DataTableSelection['all'] = false;
  if (shown > 0) all = shown === rows.length ? true : 'indeterminate';
  return {
    all,
    noun: 'rows in the chart',
    onAllChange: (checked) =>
      picker.onChange(
        new Set(
          checked
            ? rows
                .filter((row) => picker.chartable.has(row.key))
                .slice(0, picker.limit)
                .map((row) => row.key)
            : [],
        ),
      ),
  };
}

function toggled(picked: ReadonlySet<string>, key: string, on: boolean): ReadonlySet<string> {
  const next = new Set(picked);
  if (on) next.add(key);
  else next.delete(key);
  return next;
}

export function BreakdownTable({
  kind,
  breakdown,
  title,
  actions,
  limit,
  picker,
  compact = false,
}: Readonly<{
  kind: WebAnalyticsBreakdownKind;
  breakdown: WebAnalyticsBreakdown;
  title?: string;
  actions?: ReactNode;
  limit?: number;
  picker?: RowPicker;
  compact?: boolean;
}>) {
  const label = BREAKDOWN_LABELS[kind];
  const columns = breakdownColumns(label, compact);
  if (breakdown.kind === 'not_synced')
    return (
      <DataTable
        title={title}
        label={label}
        actions={actions}
        columns={columns}
        state={{
          kind: 'not_measured',
          description: `CiteLadder does not import ${label.toLowerCase()} data from Google Analytics 4 yet.`,
        }}
      />
    );
  const rows = limit === undefined ? breakdown.rows : breakdown.rows.slice(0, limit);
  const maxVisits = Math.max(0, ...breakdown.rows.map((row) => row.visits));
  return (
    <DataTable
      paging={{ noun: 'rows' }}
      title={title}
      label={label}
      actions={actions}
      columns={columns}
      selection={picker ? pickerSelection(picker, rows) : undefined}
      state={
        rows.length
          ? undefined
          : {
              kind: 'empty',
              icon: SearchX,
              heading: `No ${label.toLowerCase()} data in this period`,
            }
      }
    >
      {rows.map((row) => (
        <BreakdownRow
          key={row.key}
          row={row}
          maxVisits={maxVisits}
          picker={picker}
          compact={compact}
        />
      ))}
    </DataTable>
  );
}

function breakdownColumns(label: string, compact: boolean): DataTableColumn[] {
  const visits: DataTableColumn = {
    key: 'visits',
    label: 'Visits',
    kind: 'number',
    width: 'metric',
  };
  if (compact)
    return [
      { key: 'label', kind: 'identity', label },
      { key: 'visitors', label: 'Visitors', kind: 'number', width: 'figure' },
      visits,
    ];
  return [
    { key: 'label', kind: 'identity', label },
    { key: 'visitors', label: 'Visitors', kind: 'number', width: 'figure' },
    visits,
    { key: 'views', label: 'Page views', kind: 'number', width: 'figure', priority: 'low' },
    {
      key: 'engagement',
      label: 'Engagement rate',
      kind: 'number',
      width: 'figure',
      priority: 'low',
    },
  ];
}

function BreakdownRow({
  row,
  maxVisits,
  picker,
  compact,
}: Readonly<{
  row: WebAnalyticsRow;
  maxVisits: number;
  picker?: RowPicker;
  compact: boolean;
}>) {
  return (
    <TableRow>
      {picker ? (
        <TableSelectCell
          label={`Chart ${row.label}`}
          checked={picker.picked.has(row.key)}
          disabled={
            !picker.picked.has(row.key) &&
            (!picker.chartable.has(row.key) || picker.picked.size >= picker.limit)
          }
          onCheckedChange={(checked) => picker.onChange(toggled(picker.picked, row.key, checked))}
        />
      ) : null}
      <TableCell>{row.label}</TableCell>
      <TableCell numeric>{countOrAbsent(row.visitors)}</TableCell>
      <TableCell numeric>
        <Inline as="span" justify="end">
          <CellMeter
            label={`${row.label} visits`}
            value={row.visits}
            max={maxVisits}
            valueText={formatCount(row.visits)}
            tone="accent"
          />
          <span>{formatCount(row.visits)}</span>
        </Inline>
      </TableCell>
      {compact ? null : (
        <>
          <TableCell numeric>{countOrAbsent(row.views)}</TableCell>
          <TableCell numeric>{formatPercent(row.engagement_rate)}</TableCell>
        </>
      )}
    </TableRow>
  );
}

function countOrAbsent(value: number | null): Formatted {
  return value === null ? absent('unavailable') : formatCount(value);
}
