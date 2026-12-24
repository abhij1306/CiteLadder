import { isUnread, StaleNotice } from '@/components/ui/retained-read';
import { useQuery, type UseQueryResult } from '@tanstack/react-query';

import { ReportPage } from '@/components/templates/report-page';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { ProjectLink } from '@/components/ui/project-link';
import { AppGrid } from '@/components/ui/app-grid';
import { AreaChart } from '@/components/ui/area-chart';
import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import { ClampText } from '@/components/ui/clamp-text';
import { DisplayTime } from '@/components/ui/display-time';
import { TableCell, TableRow, YouTag } from '@/components/ui/table';
import { Inline } from '@/components/ui/layout';
import { FilterChoice } from '@/components/ui/filter-bar';
import { TextLink } from '@/components/ui/text-link';
import { Delta } from '@/components/ui/delta';
import { Value } from '@/components/ui/value';
import { ProductName } from '@/components/products/products-table';
import type {
  CommerceComparisonStatus,
  CommerceOverviewBrand,
  CommerceOverviewProduct,
  CommerceShoppingOverview,
} from '@citeladder/contracts/commerce-suite';
import { Plus, ShoppingBag } from '@/lib/icons';
import { commerceQueries } from '@/lib/api/commerce';
import type { ProductWindowDays } from '@/lib/config/commerce';
import { categoryFilter, windowFilter } from './product-scope-filters';
import { formatCount, formatMean, formatPercent, formatShortDate, pluralCount } from '@/lib/format';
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
import { SectionContent, TitledSection } from '@/components/ui/section';
import { FigureStrip, type FigureSegment } from '@/components/ui/figure-strip';
import { wholePercentAxis } from '@/lib/visibility/dashboard';

import { CatalogLeftOutNotice } from './catalog-left-out-notice';
import { CountBars } from './count-bars';
import { meanValue, rateValue } from './product-values';
import { QuietLink } from '@/components/ui/actions';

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
      <TableCell>{rateValue(row.visibility)}</TableCell>
      <TableCell>{rateValue(row.win_rate)}</TableCell>
      <TableCell>{meanValue(row.position)}</TableCell>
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
                <Inline as="span">
                  <ClampText>{row.brand}</ClampText>
                  {row.owned ? <YouTag /> : null}
                </Inline>
              </TableCell>
              <MetricCells row={row} />
              <TableCell>{rateValue(row.share_of_shelf)}</TableCell>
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
          <TableCell>{rateValue(row.visibility)}</TableCell>
        </TableRow>
      ))}
    </DataTable>
  );
}

function BrandTrend({ trend }: Readonly<{ trend: Overview['trend'] }>) {
  const you = trend.brands.find((brand) => brand.owned) ?? trend.brands[0];
  if (!you || !trend.days.length) return null;
  const percents = (brand: Overview['trend']['brands'][number]) =>
    brand.visibility.map((share) => share * 100);
  const lead = percents(you);
  return (
    <TitledSection title="Brand visibility">
      <SectionContent>
        <AreaChart
          label="Brand visibility over time"
          name={you.brand}
          you={you.owned}
          data={trend.days.map((day, index) => ({
            label: `${formatShortDate(day.date)} · ${pluralCount(day.executions, 'answer')}`,
            axisLabel: formatShortDate(day.date),
            value: lead[index] ?? null,
            timestamp: Date.parse(day.date),
          }))}
          series={trend.brands
            .filter((brand) => brand !== you)
            .map((brand) => ({ label: brand.brand, values: percents(brand) }))}
          yFormat={wholePercentAxis}
          lonePoint="plot"
        />
      </SectionContent>
    </TitledSection>
  );
}

function brandFigures(overview: Overview): FigureSegment[] {
  const own = overview.brands.find((brand) => brand.owned);
  const figure = (key: string, label: string, value: string | null): FigureSegment => ({
    key,
    label,
    value,
    missingState: 'not_measured',
  });
  return [
    {
      ...figure('visibility', 'Brand visibility', share(own?.visibility)),
      sub: measuredOn(overview),
    },
    figure('share', 'Share of shelf', share(own?.share_of_shelf)),
    figure('win', 'Win rate', share(own?.win_rate)),
    figure('position', 'Position', own?.position == null ? null : formatMean(own.position)),
    shoppingRate(overview.shopping),
    { key: 'answers', label: 'Answers', value: formatCount(overview.executions) },
  ];
}

function measuredOn({ executions, brand_executions: measured }: Overview) {
  return measured === undefined || measured === executions
    ? undefined
    : `Measured on ${formatCount(measured)} of ${pluralCount(executions, 'answer')}`;
}

const share = (value: number | null | undefined) => (value == null ? null : formatPercent(value));

function CategoryShelf({
  shelf,
  categoryId,
}: Readonly<{ shelf: Overview['category_shelf']; categoryId: string }>) {
  const missing = shelf ? 'unavailable' : 'not_measured';
  const segments = [
    {
      label: 'Product visibility',
      value: share(shelf?.product_visibility),
    },
    {
      label: 'Share of shelf',
      value: share(shelf?.share_of_shelf),
    },
    {
      label: 'Average position',
      value:
        shelf?.average_shelf_position == null ? null : formatMean(shelf.average_shelf_position),
    },
    {
      label: 'First-position rate',
      value: share(shelf?.first_position_win_rate),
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
          value,
          missingState: missing,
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
  if (query.isPending)
    return (
      <StateBlock
        kind="loading"
        label="Loading the Commerce overview"
        shape={{ kind: 'figures', count: 6 }}
      />
    );
  if (isUnread(query))
    return (
      <StateBlock
        kind="error"
        {...readErrorProps(query)}
        title="Couldn't load the Commerce overview"
        fallback="The Commerce overview could not be loaded."
      />
    );
  const overview = query.data;
  const scope: ProductScopeFilters = { window: windowDays, engine: null, promptSet: null };
  const shelf = overview.category ? (
    <CategoryShelf shelf={overview.category_shelf} categoryId={overview.category} />
  ) : null;
  const leftOut = overview.catalog_left_out ? <CatalogLeftOutNotice run="The latest run" /> : null;
  if (overview.executions === 0)
    return (
      <>
        <StaleNotice read={query} subject="the Commerce overview" />
        {leftOut}
        {shelf}
        <StateBlock
          kind="empty"
          icon={ShoppingBag}
          heading={`No shopping answers in the last ${overview.window_days} days`}
          action={
            <Button asChild>
              <ProjectLink href="/products?generate=shopping">
                <Icon icon={Plus} />
                Add prompts
              </ProjectLink>
            </Button>
          }
        />
      </>
    );
  return (
    <>
      <StaleNotice read={query} subject="the Commerce overview" />
      {leftOut}
      {shelf}
      <FigureStrip label="Your brand in shopping answers" segments={brandFigures(overview)} />
      <AppGrid layout="pair">
        <BrandTrend trend={overview.trend} />
        <RankingTable overview={overview} scope={scope} />
      </AppGrid>
      <AppGrid layout="pair">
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
      <AppGrid layout="pair">
        <CountBars
          title="Fan-out queries"
          heads={['Query', 'Answers']}
          rows={overview.fanout.queries.map((row) => ({ key: row.query, count: row.answers }))}
          empty="No fan-out queries were captured in these answers."
        />
        <CountBars
          title="Merchants"
          heads={['Merchant', 'Answers']}
          rows={overview.merchants.map((row) => ({ key: row.name, count: row.answers }))}
          empty="No answer named a merchant."
        />
      </AppGrid>
    </>
  );
}

export function ShoppingOverviewScreen() {
  const scope = useProjectScope();
  const overviewFilters = useOverviewFilters();
  const { filters } = overviewFilters;
  const catalog = useQuery(commerceQueries.catalog(scope));
  const known = catalog.data?.categories ?? [];
  const category = known.some((row) => row.id === filters.category) ? filters.category : null;
  const query = useQuery({
    ...commerceQueries.overview(scope, overviewSearch({ ...filters, category })),
    enabled: !filters.category || !catalog.isPending,
  });
  return (
    <ReportPage
      actions={<QuietLink href="/products">Open Products</QuietLink>}
      filters={{
        filters: [
          windowFilter(filters.window, overviewFilters.setWindow),
          categoryFilter(category, catalog.data, overviewFilters.setCategory),
        ],
      }}
    >
      <OverviewSections query={query} windowDays={filters.window} />
    </ReportPage>
  );
}
