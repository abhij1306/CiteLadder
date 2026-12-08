import { useQuery, type UseQueryResult } from '@tanstack/react-query';

import { ReportPage } from '@/components/templates/report-page';
import { Button } from '@/components/ui/button';
import { ProjectLink } from '@/components/ui/project-link';
import { AppGrid } from '@/components/ui/app-grid';
import { ClampText } from '@/components/ui/clamp-text';
import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import { DisplayTime } from '@/components/ui/display-time';
import { TableCell, TableCellLines, TableRow } from '@/components/ui/table';
import { FilterChoice } from '@/components/ui/filter-bar';
import { TextLink } from '@/components/ui/text-link';
import { Absence } from '@/components/ui/absence';
import { Delta } from '@/components/ui/delta';
import { Value } from '@/components/ui/value';
import { ProductName } from '@/components/products/products-table';
import type {
  CommerceComparisonStatus,
  CommerceOverviewBrand,
  CommerceOverviewProduct,
  CommerceShoppingOverview,
} from '@citeladder/contracts/commerce-suite';
import { ShoppingBag } from '@/lib/icons';
import { commerceQueries } from '@/lib/api/commerce';
import { PRODUCT_WINDOW_DAYS, type ProductWindowDays } from '@/lib/config/commerce';
import { categoryFilter, windowFilter } from './product-scope-filters';
import { formatCount, formatMean, formatPercent, pluralCount } from '@/lib/format';
import { targetHref } from '@/lib/products/targets';
import {
  overviewSearch,
  useOverviewFilters,
  type ProductScopeFilters,
} from '@/lib/products/product-filters';
import { stringUrlCodec, useUrlState } from '@/lib/navigation/url-state';
import { useProjectScope } from '@/lib/project/active-project-scope';
import { readErrorProps } from '@/components/ui/notice';
import { StateBlock } from '@/components/ui/state-block';
import { TitledSection } from '@/components/ui/section';
import { FigureStrip, type FigureSegment } from '@/components/ui/figure-strip';
import { useEngineCatalog } from '@/lib/providers/engines';

const WIDEST_WINDOW = PRODUCT_WINDOW_DAYS.at(-1) ?? '90';

const RANKINGS = [
  { value: 'brands', label: 'Brands' },
  { value: 'products', label: 'Products' },
] as const;
type Ranking = (typeof RANKINGS)[number]['value'];
const rankingCodec = stringUrlCodec<Ranking>(
  RANKINGS.map((ranking) => ranking.value),
  'brands',
);
type Overview = CommerceShoppingOverview;

const emptyTable = (heading: string) => ({ kind: 'empty', icon: ShoppingBag, heading }) as const;

const VISIBILITY: DataTableColumn = {
  key: 'visibility',
  label: 'Visibility',
  hint: 'Share of answers in the window that named it.',
  kind: 'number',
};
const METRIC_COLUMNS: readonly DataTableColumn[] = [
  VISIBILITY,
  {
    key: 'win_rate',
    label: 'Win rate',
    hint: 'Of the ranked answers that named it, the share that ranked it first.',
    kind: 'number',
  },
  {
    key: 'position',
    label: 'Position',
    hint: 'Its mean rank in the answers that ranked it; a carousel rank counts first.',
    kind: 'number',
  },
];
const SHARE_COLUMN: DataTableColumn = {
  key: 'share_of_shelf',
  label: 'Share of shelf',
  hint: 'Its products’ share of every product recommendation in the answers.',
  kind: 'number',
  width: 'metric',
};

function Measured({
  value,
  format,
}: Readonly<{ value: number | null; format: (value: number) => string }>) {
  return <Value value={value === null ? null : format(value)} absent="unavailable" />;
}

const NOT_COMPARED: Record<Exclude<CommerceComparisonStatus, 'comparable'>, string> = {
  no_baseline: 'No shopping answers in the previous period.',
  no_observations: 'No shopping answers in this period.',
  changed_context: 'The previous period used different settings.',
  identity_unavailable: 'The settings of one or both periods could not be identified.',
};

const changeColumn = (days: number): DataTableColumn => ({
  key: 'change',
  label: 'Change',
  hint: `Visibility change in points against the previous ${days} days.`,
  width: 'figure',
  kind: 'number',
});

function VisibilityChange({
  row,
  status,
}: Readonly<{
  row: CommerceOverviewProduct | CommerceOverviewBrand;
  status: CommerceComparisonStatus;
}>) {
  const change = row.visibility_change;
  return (
    <Delta
      value={change === null ? null : change * 100}
      unit=" pp"
      missingReason={status === 'comparable' ? undefined : NOT_COMPARED[status]}
    />
  );
}

function MetricCells({ row }: Readonly<{ row: CommerceOverviewProduct | CommerceOverviewBrand }>) {
  return (
    <>
      <TableCell>
        <Measured value={row.visibility} format={formatPercent} />
      </TableCell>
      <TableCell>
        <Measured value={row.win_rate} format={formatPercent} />
      </TableCell>
      <TableCell>
        <Measured value={row.position} format={formatMean} />
      </TableCell>
    </>
  );
}

function RankingTable({
  overview,
  scope,
}: Readonly<{
  overview: Overview;
  scope: ProductScopeFilters;
}>) {
  const [ranking, setRanking] = useUrlState('ranking', rankingCodec);
  const brands = ranking === 'brands';
  const count = brands ? overview.brands.length : overview.products.length;
  const empty = brands ? emptyTable('No brand ranked yet') : emptyTable('No product ranked yet');
  return (
    <DataTable
      paging={{ noun: 'rows' }}
      title="Ranking"
      actions={
        <FilterChoice label="Rank" value={ranking} options={RANKINGS} onChange={setRanking} />
      }
      columns={[
        { key: 'name', label: brands ? 'Brand' : 'Product', kind: 'identity' },
        ...METRIC_COLUMNS,
        ...(brands ? [SHARE_COLUMN] : []),
        changeColumn(overview.window_days),
      ]}
      state={count ? undefined : empty}
    >
      {brands
        ? overview.brands.map((row) => (
            <TableRow key={row.brand} highlight={row.owned}>
              <TableCell>
                <TableCellLines
                  primary={row.brand}
                  secondary={row.owned ? 'Your brand' : undefined}
                />
              </TableCell>
              <MetricCells row={row} />
              <TableCell>
                <Measured value={row.share_of_shelf} format={formatPercent} />
              </TableCell>
              <TableCell>
                <VisibilityChange row={row} status={overview.comparison.status} />
              </TableCell>
            </TableRow>
          ))
        : overview.products.map((row) => (
            <TableRow key={row.holder_id} highlight={row.kind === 'owned'}>
              <TableCell>
                <ProductName row={row} scope={scope} />
              </TableCell>
              <MetricCells row={row} />
              <TableCell>
                <VisibilityChange row={row} status={overview.comparison.status} />
              </TableCell>
            </TableRow>
          ))}
    </DataTable>
  );
}

function ProductList({
  title,
  empty,
  rows,
  scope,
}: Readonly<{
  title: string;
  empty: string;
  rows: readonly CommerceOverviewProduct[];
  scope: ProductScopeFilters;
}>) {
  return (
    <DataTable
      paging={{ noun: 'rows' }}
      title={title}
      columns={[
        { key: 'name', label: 'Product', kind: 'identity' },
        {
          key: 'appearances',
          label: 'Appearances',
          hint: 'Answers that named it.',
          kind: 'number',
        },
        VISIBILITY,
      ]}
      state={rows.length ? undefined : emptyTable(empty)}
    >
      {rows.map((row) => (
        <TableRow key={row.holder_id}>
          <TableCell>
            <ProductName row={row} scope={scope} />
          </TableCell>
          <TableCell>
            <Value value={formatCount(row.appearances)} />
          </TableCell>
          <TableCell>
            <Measured value={row.visibility} format={formatPercent} />
          </TableCell>
        </TableRow>
      ))}
    </DataTable>
  );
}

function MerchantTable({ rows }: Readonly<{ rows: Overview['merchants'] }>) {
  return (
    <DataTable
      paging={{ noun: 'rows' }}
      title="Top merchants"
      columns={[
        { key: 'domain', label: 'Merchant', kind: 'identity' },
        { key: 'answers', label: 'Answers', kind: 'number' },
        { key: 'products', label: 'Products', kind: 'number' },
      ]}
      state={rows.length ? undefined : emptyTable('No merchant yet')}
    >
      {rows.map((row) => (
        <TableRow key={row.domain}>
          <TableCell>
            <ClampText>{row.domain}</ClampText>
          </TableCell>
          <TableCell>
            <Value value={formatCount(row.answers)} />
          </TableCell>
          <TableCell>
            <Value value={formatCount(row.products)} />
          </TableCell>
        </TableRow>
      ))}
    </DataTable>
  );
}

function fanoutCoverage(fanout: Overview['fanout']) {
  const unknown = fanout.answers - fanout.answers_with_queries - fanout.answers_without_search;
  const parts = [
    pluralCount(fanout.answers, 'answer'),
    `${formatCount(fanout.answers_with_queries)} with queries`,
    `${formatCount(fanout.answers_without_search)} without a search`,
    ...(unknown ? [`${formatCount(unknown)} unknown`] : []),
  ];
  return parts.join(' · ');
}

function FanoutTable({ fanout }: Readonly<{ fanout: Overview['fanout'] }>) {
  const empty = emptyTable('No fan-out queries yet');
  return (
    <DataTable
      paging={{ noun: 'queries' }}
      title="Top fan-out queries"
      description={fanout.answers ? fanoutCoverage(fanout) : undefined}
      columns={[
        { key: 'query', label: 'Query', kind: 'identity' },
        { key: 'answers', label: 'Answers', kind: 'number' },
      ]}
      state={fanout.queries.length ? undefined : empty}
    >
      {fanout.queries.map((row) => (
        <TableRow key={row.query}>
          <TableCell>
            <ClampText>{row.query}</ClampText>
          </TableCell>
          <TableCell>
            <Value value={formatCount(row.answers)} />
          </TableCell>
        </TableRow>
      ))}
    </DataTable>
  );
}

const shelfPercent = (value: number | null) => (value === null ? null : formatPercent(value));

function CategoryShelf({
  shelf,
  categoryId,
}: Readonly<{ shelf: Overview['category_shelf']; categoryId: string }>) {
  const missing = shelf ? 'unavailable' : 'not_measured';
  const segments = [
    {
      label: 'Product visibility',
      value: shelfPercent(shelf?.product_visibility ?? null),
    },
    {
      label: 'Share of shelf',
      value: shelfPercent(shelf?.share_of_shelf ?? null),
    },
    {
      label: 'Average position',
      value:
        shelf?.average_shelf_position == null ? null : formatMean(shelf.average_shelf_position),
    },
    {
      label: 'First-position rate',
      value: shelfPercent(shelf?.first_position_win_rate ?? null),
    },
  ];
  return (
    <TitledSection
      title="Category shelf"
      description={
        shelf ? (
          <>
            <DisplayTime value={shelf.measured_at} dateOnly /> ·{' '}
            {pluralCount(shelf.successful_execution_count, 'answer')} ·{' '}
            {pluralCount(shelf.recognized_slot_count, 'recommendation')}
          </>
        ) : (
          <TextLink href={targetHref(categoryId)} text="inherit" underline="hover">
            Set up its shopping prompts
          </TextLink>
        )
      }
    >
      <FigureStrip
        segments={segments.map(({ label, value }) => ({
          key: label,
          label,
          value: value ?? <Absence state={missing} />,
        }))}
      />
    </TitledSection>
  );
}

function shoppingRate(shopping: Overview['shopping']): FigureSegment {
  return {
    key: 'shopping',
    label: 'Shopping rate',
    value: shopping.share === null ? null : formatPercent(shopping.share),
    missingState: 'not_measured',
    missingLabel: 'No ChatGPT answers',
    sub:
      shopping.share === null
        ? undefined
        : `${formatCount(shopping.carousel)} of ${pluralCount(shopping.observed, 'ChatGPT answer')}`,
  };
}

export function OverviewSections({
  query,
  windowDays,
}: Readonly<{
  query: UseQueryResult<Overview>;
  windowDays: ProductWindowDays;
}>) {
  const engines = useEngineCatalog();
  if (query.isPending)
    return (
      <StateBlock
        kind="loading"
        label="Loading the Shopping overview"
        shape={{ kind: 'figures', count: 4 }}
      />
    );
  if (query.isError)
    return (
      <StateBlock
        kind="error"
        {...readErrorProps(query)}
        title="Couldn't load the Shopping overview"
        fallback="The Shopping overview could not be loaded."
      />
    );
  const overview = query.data;
  const scope: ProductScopeFilters = { window: windowDays, engine: null, promptSet: null };
  const shelf = overview.category ? (
    <CategoryShelf shelf={overview.category_shelf} categoryId={overview.category} />
  ) : null;
  if (overview.executions === 0)
    return (
      <>
        {shelf}
        <StateBlock
          kind="empty"
          icon={ShoppingBag}
          heading={`No shopping answers in the last ${overview.window_days} days`}
          action={
            <Button asChild>
              <ProjectLink href="/products?generate=shopping">
                Generate shopping prompts
              </ProjectLink>
            </Button>
          }
        />
      </>
    );
  return (
    <>
      {shelf}
      <FigureStrip
        segments={[
          {
            key: 'answers',
            label: 'Answers',
            value: formatCount(overview.executions),
            sub: `In the last ${overview.window_days} days`,
          },
          {
            key: 'recommendations',
            label: 'Product recommendations',
            value: formatCount(overview.slots),
          },
          shoppingRate(overview.shopping),
          {
            key: 'engines',
            label: 'Engines',
            value: overview.engines.map((engine) => engines.label(engine)).join(', '),
          },
        ]}
      />
      <RankingTable overview={overview} scope={scope} />
      <AppGrid layout="halves">
        <ProductList
          title="Most visible"
          empty="No product named yet"
          rows={overview.most_visible}
          scope={scope}
        />
        <ProductList
          title="Least visible"
          empty="Every product is listed under Most visible"
          rows={overview.least_visible}
          scope={scope}
        />
      </AppGrid>
      <AppGrid layout="halves">
        <MerchantTable rows={overview.merchants} />
        <FanoutTable fanout={overview.fanout} />
      </AppGrid>
    </>
  );
}

export function ShoppingOverviewScreen() {
  const { workspaceId, projectId } = useProjectScope();
  const scope = { workspaceId, projectId };
  const overviewFilters = useOverviewFilters();
  const { filters } = overviewFilters;
  const catalog = useQuery(commerceQueries.catalog(scope));
  const known = catalog.data?.categories ?? [];
  const category = known.some((row) => row.id === filters.category) ? filters.category : null;
  const query = useQuery({
    ...commerceQueries.overview(scope, overviewSearch({ ...filters, category })),
    enabled: !filters.category || !catalog.isPending,
  });
  const widest = useQuery({
    ...commerceQueries.overview(scope, overviewSearch({ window: WIDEST_WINDOW, category: null })),
    enabled: query.data?.executions === 0,
  });
  const neverAnswered = widest.data?.executions === 0;
  return (
    <ReportPage
      actions={
        query.data?.executions === 0 ? null : (
          <TextLink text="link" underline="hover" box="go" href="/products">
            Open Products
          </TextLink>
        )
      }
      filters={
        neverAnswered
          ? undefined
          : {
              filters: [
                windowFilter(filters.window, overviewFilters.setWindow),
                categoryFilter(category, catalog.data, overviewFilters.setCategory),
              ],
            }
      }
    >
      <OverviewSections query={query} windowDays={filters.window} />
    </ReportPage>
  );
}
