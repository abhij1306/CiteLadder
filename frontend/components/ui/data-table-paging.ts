import { Children, isValidElement, type ReactNode } from 'react';

import { pageNumberControls, useResizableTablePage } from '@/components/ui/pager';
import type { DataTablePager } from '@/components/ui/data-table';

export type DataTablePaging = Readonly<{ noun: string }>;

export function useRowPaging({
  children,
  paging,
  pager,
  pageSize,
}: Readonly<{
  children: ReactNode;
  paging: DataTablePaging | undefined;
  pager: DataTablePager | undefined;
  pageSize: number | undefined;
}>): Readonly<{ rows: ReactNode; pager?: DataTablePager; pageSize?: number }> {
  const rows = paging ? Children.toArray(children) : [];
  const resetKey = rows.map((row) => (isValidElement(row) ? row.key : '')).join('|');
  const client = useResizableTablePage(rows.length, { resetKey });
  if (!paging) return { rows: children, pager, pageSize };
  const { page, setPage, pageCount, from, to } = client;
  return {
    rows: rows.slice(Math.max(0, from - 1), to),
    pageSize: pageCount > 1 ? client.pageSize : undefined,
    pager: {
      range: { from, to, total: rows.length, noun: paging.noun },
      pageSize: client.pageSizeControl,
      onFirst: () => setPage(1),
      ...pageNumberControls(page, pageCount, setPage),
    },
  };
}
