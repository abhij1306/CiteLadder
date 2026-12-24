import type { ReactNode } from 'react';

import type { TableToolbarProps } from '@/components/ui/filter-bar';
import {
  DataTable,
  type DataTableColumn,
  type DataTablePager,
  type DataTableState,
} from '@/components/ui/data-table';
import { queryTableState } from '@/components/ui/state-block';
import {
  TableActionsCell,
  TableCell,
  TableCellLines,
  TableCellStack,
  TableRow,
} from '@/components/ui/table';
import { TextLink } from '@/components/ui/text-link';
import { Absence } from '@/components/ui/absence';
import { MarkStack } from '@/components/ui/mark-stack';
import { ProductImage } from '@/components/ui/product-image';
import { ClampText } from '@/components/ui/clamp-text';
import { Tooltip } from '@/components/ui/tooltip';
import { Value } from '@/components/ui/value';
import type {
  CommerceProductList,
  CommerceProductRow,
  CommerceProductSort,
} from '@citeladder/contracts/commerce-suite';
import {
  holderCaption,
  PRODUCT_COLUMNS,
  LIST_SEPARATOR,
  listCell,
  type ListCell,
  type ProductCell,
  type ProductColumnKey,
} from '@/lib/products/product-columns';
import {
  productHref,
  type ProductFilters,
  type ProductScopeFilters,
} from '@/lib/products/product-filters';
import { PackageOpen } from '@/lib/icons';
import { useProjectScope } from '@/lib/project/active-project-scope';
import type { UseQueryResult } from '@tanstack/react-query';

import { AddToTracking } from './product-catalog-controls';
import { Inline } from '@/components/ui/layout';
import { Text } from '@/components/ui/typography';
import { Pressable } from '@/components/ui/pressable';

const SORTABLE: Partial<Record<ProductColumnKey, CommerceProductSort>> = {
  visibility: 'visibility',
  win_rate: 'win_rate',
  position: 'position',
};

const TEXT_COLUMNS: ReadonlySet<ProductColumnKey> = new Set([
  'competing_brands',
  'competing_products',
  'fan_out',
  'merchants',
]);

const LOW_PRIORITY: ReadonlySet<ProductColumnKey> = new Set([
  'gtin',
  'catalog_brand',
  'description_chars',
  'category_depth',
  'image_count',
  'mentioned_price',
  'rating',
  'catalog_price',
  'catalog_rating',
  'merchants',
  'ai_revenue',
]);
const COLUMN_WIDTHS: Record<ProductColumnKey, DataTableColumn['width']> = {
  visibility: 'shortMetric',
  appearances: 'shortMetric',
  win_rate: 'shortMetric',
  position: 'shortMetric',
  competing_brands: 'category',
  competing_products: 'category',
  fan_out: 'category',
  gtin: 'shortMetric',
  catalog_brand: 'shortMetric',
  description_chars: 'figure',
  category_depth: 'figure',
  image_count: 'shortMetric',
  mentioned_price: 'figure',
  rating: 'figure',
  catalog_price: 'figure',
  catalog_rating: 'figure',
  merchants: 'category',
  ai_revenue: 'metric',
  merchant_issues: 'shortMetric',
};

function MetricValue({ cell, text }: Readonly<{ cell: ListCell; text: boolean }>) {
  let value: ReactNode;
  if (cell.kind === 'marks')
    return (
      <MarkStack
        marks={cell.marks.map((mark) => ({
          key: mark.label,
          tip: mark.label,
          mark: { name: mark.name, websiteUrl: mark.websiteUrl, initials: false },
        }))}
        more={cell.more}
      />
    );
  if (cell.kind === 'missing') value = <MissingValue cell={cell} />;
  else value = text ? <FirstOfList text={cell.text} /> : <Value value={cell.text} />;
  if (!cell.note || text) return value;
  return (
    <Inline as="span" inline nowrap align="baseline">
      {value}
      <Text variant="description">{cell.note}</Text>
    </Inline>
  );
}

function FirstOfList({ text }: Readonly<{ text: string }>) {
  const [first, ...rest] = text.split(LIST_SEPARATOR);
  if (!rest.length) return <ClampText>{text}</ClampText>;
  return (
    <Inline as="span" inline nowrap align="baseline">
      <ClampText>{first}</ClampText>
      <Tooltip content={rest.join(LIST_SEPARATOR)}>
        <Pressable text="description" look="inline">
          +{rest.length} more
        </Pressable>
      </Tooltip>
    </Inline>
  );
}

export function MissingValue({
  cell,
}: Readonly<{ cell: Extract<ProductCell, { kind: 'missing' }> }>) {
  switch (cell.state) {
    case 'none':
      return <Absence state="none" />;
    case 'not_applicable':
      return <Absence state="not_applicable" />;
    case 'unknown':
      return <Absence state="unavailable" label="Unknown" />;
    case 'unavailable':
      return <Absence state="not_measured" />;
    default: {
      const exhaustive: never = cell.state;
      return exhaustive;
    }
  }
}

export type ProductsEmpty =
  | Readonly<{ kind: 'empty'; source: ProductFilters['source'] }>
  | Readonly<{ kind: 'filtered'; onClear: () => void }>;

export function ProductName({
  row,
  scope,
  image,
  summary,
}: Readonly<{
  row: Pick<CommerceProductRow, 'holder_id' | 'name' | 'brand' | 'kind'>;
  scope: ProductScopeFilters;
  image?: string | null;
  summary?: string;
}>) {
  const name = (
    <TextLink href={productHref(row.holder_id, scope)} text="inherit" underline="hover">
      {row.name}
    </TextLink>
  );
  const caption = summary || (row.kind === 'owned' ? row.brand : holderCaption(row));
  if (image === undefined)
    return <TableCellLines primary={name} secondary={caption || undefined} />;
  return (
    <Inline as="span" align="center">
      {image ? <ProductImage src={image} size="row" /> : null}
      <TableCellStack
        primary={<ClampText rowTitle>{name}</ClampText>}
        secondary={caption ? <ClampText>{caption}</ClampText> : undefined}
      />
    </Inline>
  );
}

export function ProductsTable({
  query,
  columns,
  sort,
  onSort,
  pager,
  pageSize,
  scope,
  trackable = false,
  empty,
  description,
  actions,
  toolbar,
  onRetry = () => void query.refetch(),
}: Readonly<{
  actions?: ReactNode;
  toolbar?: TableToolbarProps;
  empty: ProductsEmpty;
  onRetry?: () => void;
  description?: ReactNode;
  pageSize: number;
  query: UseQueryResult<CommerceProductList>;
  trackable?: boolean;
  scope: ProductScopeFilters;
  columns: readonly ProductColumnKey[];
  sort: CommerceProductSort;
  onSort: (sort: CommerceProductSort) => void;
  pager: DataTablePager;
}>) {
  const shown = PRODUCT_COLUMNS.filter((column) => columns.includes(column.key));
  const tableColumns: DataTableColumn[] = [
    {
      key: 'product',
      label: 'Product',
      kind: 'identity',
      sort: { active: sort === 'name', descending: false, onSort: () => onSort('name') },
    },
    ...shown.map((column): DataTableColumn => {
      const sortKey = SORTABLE[column.key];
      return {
        key: column.key,
        label: column.label,
        hint: column.hint,
        width: COLUMN_WIDTHS[column.key],
        kind: TEXT_COLUMNS.has(column.key) ? 'text' : 'number',
        ...(LOW_PRIORITY.has(column.key) ? { priority: 'low' as const } : {}),
        ...(sortKey
          ? {
              sort: {
                active: sort === sortKey,
                descending: sortKey !== 'position',
                onSort: () => onSort(sortKey),
              },
            }
          : {}),
      };
    }),
    ...(trackable
      ? [
          {
            key: 'track',
            label: 'Tracking',
            width: 'name',
            kind: 'actions',
            hideLabel: true,
          } satisfies DataTableColumn,
        ]
      : []),
  ];
  const projectScope = useProjectScope();
  const rows = query.data?.items ?? [];
  return (
    <DataTable
      label="Products"
      description={description}
      actions={actions}
      toolbar={toolbar}
      columns={tableColumns}
      pageSize={pageSize}
      busy={{ active: query.isFetching && !query.isPending, label: 'Updating products' }}
      {...tableState({ query, empty, onRetry })}
      pager={pager}
    >
      {rows.map((row) => (
        <TableRow key={row.holder_id} highlight={trackable && row.kind === 'owned'}>
          <TableCell>
            <ProductName row={row} scope={scope} image={row.image_url} summary={row.summary} />
          </TableCell>
          {shown.map((column) => {
            const cell = listCell(row, column.key, query.data?.revenue_currency ?? null);
            return (
              <TableCell key={column.key}>
                <MetricValue cell={cell} text={TEXT_COLUMNS.has(column.key)} />
              </TableCell>
            );
          })}
          {trackable ? (
            <TableActionsCell>
              {row.kind === 'ai_observed_competitor' ? (
                <AddToTracking scope={projectScope} candidateId={row.holder_id} name={row.name} />
              ) : null}
            </TableActionsCell>
          ) : null}
        </TableRow>
      ))}
    </DataTable>
  );
}

const EMPTY_COPY = {
  catalog: { heading: 'No products yet' },
  all: { heading: 'No products yet' },
  competitors: { heading: 'No competitors yet' },
  archived: { heading: 'No archived products' },
} as const satisfies Record<ProductFilters['source'], { heading: string }>;

function tableState({
  query,
  empty,
  onRetry,
}: Readonly<{
  query: UseQueryResult<CommerceProductList>;
  empty: ProductsEmpty;
  onRetry: () => void;
}>) {
  return queryTableState(
    { ...query, refetch: onRetry },
    {
      subject: 'products',
      empty: (data): DataTableState | undefined => {
        if (data.items.length) return undefined;
        if (empty.kind === 'filtered')
          return {
            kind: 'filtered',
            heading: 'No products match these filters',
            onClear: empty.onClear,
          };
        return { kind: 'empty', icon: PackageOpen, ...EMPTY_COPY[empty.source] };
      },
    },
  );
}
