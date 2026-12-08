import { useState } from 'react';

import type { DataTableColumn } from '@/components/ui/data-table-columns';

type SortValue = string | number | null | undefined;

function compareValues(a: string | number, b: string | number): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });
}

function sortRows<T>(rows: readonly T[], value: (row: T) => SortValue, descending: boolean): T[] {
  return [...rows].sort((left, right) => {
    const a = value(left);
    const b = value(right);
    if (a == null || b == null) return Number(a == null) - Number(b == null);
    const order = compareValues(a, b);
    return descending ? -order : order;
  });
}

export function useTableSort<T, K extends string>(
  rows: readonly T[],
  sortBy: Readonly<Record<K, (row: T) => SortValue>>,
) {
  const [sort, setSort] = useState<Readonly<{ key: K; descending: boolean }> | null>(null);
  const sortable = (key: string): key is K => Object.hasOwn(sortBy, key);
  const sortFor = (key: K) => ({
    active: sort?.key === key,
    descending: sort?.key === key && sort.descending,
    onSort: () =>
      setSort((current) => ({
        key,
        descending:
          current?.key === key
            ? !current.descending
            : typeof rows.map(sortBy[key]).find((value) => value != null) === 'number',
      })),
  });
  return {
    rows: sort ? sortRows(rows, sortBy[sort.key], sort.descending) : rows,
    columns: (columns: readonly DataTableColumn[]) =>
      columns.map((column) =>
        sortable(column.key) ? { ...column, sort: sortFor(column.key) } : column,
      ),
  };
}
