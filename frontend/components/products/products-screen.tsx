import { useState } from 'react';
import { useQuery, type UseQueryResult } from '@tanstack/react-query';

import { ReportPage } from '@/components/templates/report-page';
import { Button } from '@/components/ui/button';
import { AllFiltersMenu } from '@/components/ui/filter-bar';
import { ExportAction } from '@/components/ui/export-action';
import { Icon } from '@/components/ui/icon';
import { Menu, MenuCheckboxItem, MenuContent, MenuLabel, MenuTrigger } from '@/components/ui/menu';
import { SearchField } from '@/components/ui/search-field';
import { isUnread, StaleNotice } from '@/components/ui/retained-read';
import { Notice, readErrorProps } from '@/components/ui/notice';
import { StateBlock } from '@/components/ui/state-block';
import { TabPanel, TabRow, TabsRoot } from '@/components/ui/tabs';
import { TextLink } from '@/components/ui/text-link';
import { Text } from '@/components/ui/typography';
import type { CommerceProductSource } from '@citeladder/contracts/commerce-suite';
import { Columns3, PackageOpen } from '@/lib/icons';
import { commerceQueries } from '@/lib/api/commerce';
import { promptsQueries } from '@/lib/api/prompts';
import { downloadCsv } from '@/lib/csv/download';
import { todayIso } from '@/lib/iso-day';
import { useCatalogProjection } from '@/lib/products/use-catalog-projection';
import {
  PRODUCT_COLUMNS,
  productCsv,
  useProductColumns,
  type ProductColumnKey,
} from '@/lib/products/product-columns';
import {
  DEFAULT_PRODUCT_FILTERS,
  productSearch,
  useProductFilters,
  type ProductFilters,
} from '@/lib/products/product-filters';
import { targetHref } from '@/lib/products/targets';
import { isTablePageSize, TABLE_DEFAULT_PAGE_SIZE, type TablePageSize } from '@/lib/config/tables';
import { setUrlParams } from '@/lib/navigation/url-state';
import { TABLE_SEARCH_DEBOUNCE_MS } from '@/lib/config/operational';
import { useDebounced } from '@/lib/use-debounced';
import { useEngineCatalog } from '@/lib/providers/engines';
import { useProjectScope } from '@/lib/project/active-project-scope';
import { pageRange } from '@/lib/table/use-cursor-table';

import {
  categoryFilter,
  holderFilter,
  issuesFilter,
  productScopeFilters,
} from './product-scope-filters';
import { ConfirmBusinessModelLink, useCatalogHeader } from './catalog-header';
import { ProductsTable, type ProductsEmpty } from './products-table';
import { GenerateShoppingPrompts } from './generate-shopping-prompts';

const VIEWS = [
  { value: 'catalog', label: 'My catalog' },
  { value: 'archived', label: 'Archived' },
] as const satisfies readonly { value: CommerceProductSource; label: string }[];

function ColumnSettings({
  shown,
  onToggle,
}: Readonly<{ shown: readonly ProductColumnKey[]; onToggle: (key: ProductColumnKey) => void }>) {
  return (
    <Menu>
      <MenuTrigger asChild>
        <Button variant="secondary">
          <Icon icon={Columns3} />
          Columns
          <Text variant="description">{shown.length}</Text>
        </Button>
      </MenuTrigger>
      <MenuContent>
        <MenuLabel>Columns</MenuLabel>
        {PRODUCT_COLUMNS.map((column) => (
          <MenuCheckboxItem
            key={column.key}
            checked={shown.includes(column.key)}
            onSelect={(event) => event.preventDefault()}
            onCheckedChange={() => onToggle(column.key)}
          >
            {column.label}
          </MenuCheckboxItem>
        ))}
      </MenuContent>
    </Menu>
  );
}

function useCursorStack(search: string) {
  const [state, setState] = useState<{ search: string; stack: (string | null)[] }>({
    search,
    stack: [null],
  });
  const stack = state.search === search ? state.stack : [null];
  return {
    cursor: stack.at(-1) ?? null,
    page: stack.length,
    next: (cursor: string) => setState({ search, stack: [...stack, cursor] }),
    prev: () => setState({ search, stack: stack.slice(0, -1) }),
    first: () => setState({ search, stack: [null] }),
  };
}

function productRange({
  page,
  pageSize,
  shown,
  total,
}: Readonly<{ page: number; pageSize: number; shown: number; total: number | undefined }>) {
  const span = pageRange(page, pageSize, shown);
  const noun = 'products';
  return total === undefined ? { ...span, cursor: true as const, noun } : { ...span, total, noun };
}

function narrowed(filters: ProductFilters): boolean {
  return Boolean(
    filters.q.trim() ||
    filters.category ||
    filters.engine ||
    filters.promptSet ||
    filters.issues ||
    filters.window !== DEFAULT_PRODUCT_FILTERS.window,
  );
}

function noProducts({
  catalog,
  page,
  filters,
}: Readonly<{
  catalog: Pick<
    UseQueryResult<{ product_total: number; archived_total: number }>,
    'data' | 'isError'
  >;
  page: Pick<UseQueryResult<{ items: readonly unknown[] }>, 'data' | 'isError'>;
  filters: ProductFilters;
}>) {
  if (catalog.isError || page.isError) return false;
  if (filters.source !== 'catalog' || narrowed(filters)) return false;
  return (
    catalog.data?.product_total === 0 &&
    catalog.data.archived_total === 0 &&
    page.data?.items.length === 0
  );
}

function NoProducts({ empty }: Readonly<{ empty: ReturnType<typeof useCatalogHeader>['empty'] }>) {
  return (
    <>
      {empty.notices}
      <StateBlock
        kind="empty"
        icon={PackageOpen}
        heading="No products yet"
        description={empty.businessModelUnconfirmed ? <ConfirmBusinessModelLink /> : undefined}
        action={empty.actions}
      />
    </>
  );
}

export function ProductsScreen() {
  const { workspaceId, projectId } = useProjectScope();
  return <ProductsContent workspaceId={workspaceId} projectId={projectId} />;
}

function ProductsContent({
  workspaceId,
  projectId,
}: Readonly<{ workspaceId: string; projectId: string }>) {
  const scope = { workspaceId, projectId };
  const productFilters = useProductFilters();
  const { filters } = productFilters;
  const [pageSize, setPageSize] = useState<TablePageSize>(TABLE_DEFAULT_PAGE_SIZE);
  const q = useDebounced(filters.q, TABLE_SEARCH_DEBOUNCE_MS);
  const search = productSearch({ ...filters, q }, pageSize);
  const cursors = useCursorStack(search);
  const page = useQuery(commerceQueries.products(scope, search, cursors.cursor));
  const catalog = useQuery(commerceQueries.catalog(scope));
  const buyerPrompts = useQuery(commerceQueries.buyerPrompts(scope));
  const projection = useCatalogProjection(projectId, catalog);
  const promptSets = useQuery(promptsQueries.sets(scope));
  const engines = useEngineCatalog();
  const header = useCatalogHeader({
    workspaceId,
    projectId,
    query: catalog,
    projection,
    tableReadFailed: page.isError,
  });
  const columns = useProductColumns();
  const rows = page.data?.items ?? [];
  const empty: ProductsEmpty = narrowed(filters)
    ? {
        kind: 'filtered',
        onClear: () =>
          setUrlParams({
            q: null,
            category: null,
            engine: null,
            prompt_set: null,
            window: null,
            issues: null,
          }),
      }
    : { kind: 'empty', source: filters.source };
  const archived = filters.source === 'archived';
  const selectedCategory = catalog.data?.categories.find((row) => row.id === filters.category);
  const exportRows = () => {
    const csv = productCsv(rows, columns.shown, page.data?.revenue_currency ?? null);
    downloadCsv(`citeladder-products-${todayIso()}`, csv.headers, csv.rows);
  };
  const tableFilters = [
    ...(archived ? [] : [holderFilter(filters.source, productFilters.setSource)]),
    categoryFilter(filters.category, catalog.data, productFilters.setCategory),
    issuesFilter(filters.issues, productFilters.setIssues),
    ...productScopeFilters({
      scope: productFilters,
      engines,
      promptSets: promptSets.data?.prompt_sets ?? [],
    }),
  ];
  const none = noProducts({ catalog, page, filters });
  const view = archived ? 'archived' : 'catalog';
  return (
    <TabsRoot
      value={view}
      onValueChange={(next) =>
        productFilters.setSource(next === 'archived' ? 'archived' : 'catalog')
      }
    >
      <ReportPage
        actions={
          <>
            <GenerateShoppingPrompts
              projectId={projectId}
              catalog={catalog}
              buyerPrompts={buyerPrompts}
            />
            {none ? header.empty.dialog : header.actions}
          </>
        }
        tabs={
          <TabRow
            ariaLabel="Products shown"
            items={VIEWS.map((view) => ({
              ...view,
              count:
                view.value === 'archived'
                  ? catalog.data?.archived_total
                  : catalog.data?.product_total,
            }))}
          />
        }
      >
        <TabPanel value={view}>
          {none ? (
            <NoProducts empty={header.empty} />
          ) : (
            <>
              {header.notices}
              <StaleNotice read={buyerPrompts} subject="shopping prompts" />
              {isUnread(buyerPrompts) ? (
                <Notice
                  kind="read"
                  {...readErrorProps(buyerPrompts)}
                  title="Couldn't load shopping prompts"
                  fallback="Shopping prompts could not be loaded."
                />
              ) : null}
              <ProductsTable
                query={page}
                onRetry={() => {
                  void page.refetch();
                  header.retryReads();
                }}
                scope={filters}
                empty={empty}
                description={
                  selectedCategory ? (
                    <TextLink href={targetHref(selectedCategory.id)} text="caption">
                      Open {selectedCategory.name}
                    </TextLink>
                  ) : undefined
                }
                toolbar={{
                  search: (
                    <SearchField
                      value={filters.q}
                      onValueChange={productFilters.setQ}
                      onClear={() => productFilters.setQ('')}
                      placeholder="Search products"
                      aria-label="Search products"
                    />
                  ),
                }}
                actions={
                  <>
                    <AllFiltersMenu filters={tableFilters} align="end" />
                    <ColumnSettings shown={columns.shown} onToggle={columns.toggle} />
                    <ExportAction
                      scope="table"
                      formats={['csv']}
                      disabled={rows.length === 0}
                      onExport={async () => exportRows()}
                    />
                  </>
                }
                trackable={!archived && filters.source !== 'catalog'}
                columns={columns.shown}
                sort={filters.sort}
                onSort={productFilters.setSort}
                pageSize={pageSize}
                pager={{
                  pageSize: {
                    value: pageSize,
                    onChange: (size) => {
                      if (isTablePageSize(size)) setPageSize(size);
                    },
                  },
                  range: productRange({
                    page: cursors.page,
                    pageSize,
                    shown: rows.length,
                    total: page.data?.total,
                  }),
                  canPrev: cursors.page > 1,
                  canNext: Boolean(page.data?.next_cursor),
                  onPrev: cursors.prev,
                  onNext: () => {
                    if (page.data?.next_cursor) cursors.next(page.data.next_cursor);
                  },
                  onFirst: cursors.first,
                  busy: page.isFetching,
                }}
              />
            </>
          )}
        </TabPanel>
      </ReportPage>
    </TabsRoot>
  );
}
