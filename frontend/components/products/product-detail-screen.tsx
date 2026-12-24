import { isUnread, StaleNotice } from '@/components/ui/retained-read';
import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useParams } from 'react-router-dom';

import { NotFoundScreen } from '@/components/templates/not-found-screen';
import { RecordPage } from '@/components/templates/record-page';
import { Absence } from '@/components/ui/absence';
import { AppGrid } from '@/components/ui/app-grid';
import { FigureStrip, type FigureSegment } from '@/components/ui/figure-strip';
import { InfoHint } from '@/components/ui/info-hint';
import { readErrorProps } from '@/components/ui/notice';
import { RecordIdentityLoading } from '@/components/ui/record-identity';
import { SectionStack } from '@/components/ui/section';
import { PageShape, SkeletonFrame } from '@/components/ui/skeleton-block';
import { StateBlock } from '@/components/ui/state-block';
import { HeldTabRow, TabPanel, TabRow, TabsRoot } from '@/components/ui/tabs';
import type { CommerceCatalog, CommerceProductDetail } from '@citeladder/contracts/commerce-suite';
import { commerceQueries } from '@/lib/api/commerce';
import { isNotFound } from '@/lib/api/errors';
import { formatCount, formatShortDate } from '@/lib/format';
import { promptsQueries } from '@/lib/api/prompts';
import { stringUrlCodec, useUrlState } from '@/lib/navigation/url-state';
import { useCompetitorDiscovery } from '@/lib/products/competitor-discovery';
import {
  PRODUCT_COLUMNS,
  productCell,
  type ProductRowColumn,
} from '@/lib/products/product-columns';
import {
  productScopeSearch,
  useProductScopeFilters,
  type ProductScopeFilters,
} from '@/lib/products/product-filters';
import { useProjectScope } from '@/lib/project/active-project-scope';
import { useEngineCatalog } from '@/lib/providers/engines';

import { ProductCatalog } from './product-catalog';
import { AddToTracking, ProductCatalogControls } from './product-catalog-controls';
import { ProductIdentity } from './product-identity';
import { ProductNotNamed } from './product-not-named';
import { EngineOutcomes, ProductPrompts } from './product-prompts';
import { productScopeFilters } from './product-scope-filters';
import {
  CoFeaturedProducts,
  FanOutQueries,
  Merchants,
  PositionVsCompetitors,
  ProductTrend,
  RankSplit,
  Sources,
} from './product-sections';
import { MissingValue } from './products-table';
import { SetupCompetitors } from './setup-competitors';
import { SetupPrompts } from './setup-prompts';

const KPIS = [
  'visibility',
  'win_rate',
  'position',
  'appearances',
  'mentioned_price',
  'rating',
] as const satisfies readonly ProductRowColumn[];

const TABS = ['overview', 'prompts', 'catalog'] as const;
type ProductTab = (typeof TABS)[number];
const TAB_LABELS = {
  overview: 'Overview',
  prompts: 'Prompts',
  catalog: 'Catalog',
} as const satisfies Record<ProductTab, string>;
const tabCodec = stringUrlCodec<ProductTab>(TABS, 'overview');

const trailFrom = (filters: ProductScopeFilters) => [
  { label: 'Products', href: `/products?${productScopeSearch(filters)}` },
];
type Trail = ReturnType<typeof trailFrom>;
type Scope = ReturnType<typeof useProductScopeFilters>;

const CRUMB_CHARS = 48;

function shortName(name: string): string {
  if (name.length <= CRUMB_CHARS) return name;
  const start = name.slice(0, CRUMB_CHARS);
  const space = start.lastIndexOf(' ');
  return `${(space > 0 ? start.slice(0, space) : start).trimEnd()}…`;
}

const nameSlots = (name: string) => ({ title: name, crumb: { label: shortName(name) } });

function useScopeFilterBar(scope: Scope) {
  const promptSets = useQuery(promptsQueries.sets(useProjectScope()));
  const engines = useEngineCatalog();
  return {
    filters: productScopeFilters({
      scope,
      engines,
      promptSets: promptSets.data?.prompt_sets ?? [],
    }),
  };
}

function ProductReadState({
  read,
  trail,
  scope,
  name,
}: Readonly<{ read: UseQueryResult; trail: Trail; scope: Scope; name?: string }>) {
  const filters = useScopeFilterBar(scope);
  const [tab] = useUrlState('tab', tabCodec);
  if (read.isError)
    return (
      <RecordPage trail={trail} {...(name ? nameSlots(name) : {})}>
        <StateBlock
          kind="error"
          {...readErrorProps(read)}
          title="Couldn't load this product"
          fallback="This product could not be loaded."
        />
      </RecordPage>
    );
  return (
    <RecordPage
      trail={trail}
      {...(name ? nameSlots(name) : {})}
      lead={<RecordIdentityLoading label="Loading product" />}
      tabs={
        <HeldTabRow labels={TABS.map((value) => TAB_LABELS[value])} selected={TAB_LABELS[tab]} />
      }
      filters={filters}
    >
      <SkeletonFrame label="Loading product" variant="product" layout="section">
        <PageShape shape={{ kind: 'figures', count: KPIS.length }} />
        <PageShape shape={{ kind: 'chart' }} />
      </SkeletonFrame>
    </RecordPage>
  );
}

export function ProductDetailScreen() {
  const { targetId = '' } = useParams();
  const projectScope = useProjectScope();
  const scope = useProductScopeFilters();
  const catalog = useQuery(commerceQueries.catalog(projectScope));
  const trail = trailFrom(scope.filters);
  if (isUnread(catalog) || !catalog.data)
    return <ProductReadState read={catalog} trail={trail} scope={scope} />;
  const category = catalog.data.categories.find((row) => row.id === targetId);
  if (category) return <CategorySetup category={category} catalog={catalog} trail={trail} />;
  const listed = catalog.data.products.find((row) => row.id === targetId);
  return (
    <ProductPage
      key={targetId}
      holderId={targetId}
      scope={scope}
      trail={trail}
      listedName={listed?.name}
    />
  );
}

function CategorySetup({
  category,
  catalog,
  trail,
}: Readonly<{
  category: CommerceCatalog['categories'][number];
  catalog: UseQueryResult;
  trail: Trail;
}>) {
  const projectScope = useProjectScope();
  const { projectId } = projectScope;
  const competitors = useQuery(commerceQueries.competitors(projectScope));
  const buyerPrompts = useQuery(commerceQueries.buyerPrompts(projectScope));
  const discovery = useCompetitorDiscovery(projectId);
  return (
    <RecordPage title={category.name} trail={trail}>
      <StaleNotice read={catalog} subject="the catalog" />
      <SetupPrompts
        key={category.id}
        projectId={projectId}
        categoryId={category.id}
        categoryLabel={category.name}
        query={buyerPrompts}
      />
      <SetupCompetitors
        projectId={projectId}
        target={{ kind: 'category', id: category.id }}
        query={competitors}
        discovery={discovery}
      />
    </RecordPage>
  );
}

function ProductPage({
  holderId,
  scope,
  trail,
  listedName,
}: Readonly<{
  holderId: string;
  scope: Scope;
  trail: Trail;
  listedName: string | undefined;
}>) {
  const projectScope = useProjectScope();
  const detail = useQuery(
    commerceQueries.productDetail(projectScope, holderId, productScopeSearch(scope.filters)),
  );
  const filters = useScopeFilterBar(scope);
  const [tab, setTab] = useUrlState('tab', tabCodec);
  if (isNotFound(detail.error)) return <NotFoundScreen />;
  if (isUnread(detail) || !detail.data)
    return <ProductReadState read={detail} trail={trail} scope={scope} name={listedName} />;
  const data = detail.data;
  const { product } = data;
  const { catalog } = product;
  const tabs = TABS.filter((value) => value !== 'catalog' || catalog);
  const shown = tabs.includes(tab) ? tab : 'overview';
  const page = (notices: ReactNode, actions: ReactNode) => (
    <TabsRoot value={shown} onValueChange={setTab}>
      <RecordPage
        {...nameSlots(product.name)}
        trail={trail}
        busy={detail.isFetching}
        actions={actions}
        tabs={
          <TabRow
            ariaLabel="Product views"
            items={tabs.map((value) => ({ value, label: TAB_LABELS[value] }))}
          />
        }
        filters={filters}
        lead={<ProductIdentity detail={data} onOpenCatalog={() => setTab('catalog')} />}
        identity={notices}
      >
        <StaleNotice read={detail} subject="the product" />
        <ProductKpis detail={data} />
        <TabPanel value={shown}>
          {shown === 'overview' ? <Overview detail={data} scope={scope.filters} /> : null}
          {shown === 'prompts' ? <ProductPrompts detail={data} /> : null}
          {shown === 'catalog' && catalog ? (
            <ProductCatalog detail={data} catalog={catalog} />
          ) : null}
        </TabPanel>
      </RecordPage>
    </TabsRoot>
  );
  if (catalog)
    return (
      <ProductCatalogControls scope={projectScope} product={product} catalog={catalog}>
        {({ notices, actions }) => page(notices, actions)}
      </ProductCatalogControls>
    );
  return page(
    null,
    product.kind === 'ai_observed_competitor' ? (
      <AddToTracking scope={projectScope} candidateId={product.holder_id} name={product.name} />
    ) : null,
  );
}

function Overview({
  detail,
  scope,
}: Readonly<{ detail: CommerceProductDetail; scope: ProductScopeFilters }>) {
  if (detail.answer_total === 0) return <ProductNotNamed detail={detail} scope={scope} />;
  return (
    <SectionStack>
      <AppGrid layout="pair">
        <ProductTrend detail={detail} />
        <CoFeaturedProducts detail={detail} scope={scope} />
      </AppGrid>
      <PositionVsCompetitors detail={detail} />
      <AppGrid layout="pair">
        <EngineOutcomes detail={detail} />
        <RankSplit detail={detail} />
      </AppGrid>
      <AppGrid layout="pair">
        <FanOutQueries detail={detail} />
        <Merchants detail={detail} />
      </AppGrid>
      <Sources detail={detail} />
    </SectionStack>
  );
}

function kpiSegment(detail: CommerceProductDetail, key: ProductRowColumn): FigureSegment {
  const column = PRODUCT_COLUMNS.find((row) => row.key === key);
  const label = column?.label ?? key;
  const cell = productCell(detail.product, key, detail.revenue_currency);
  return {
    key,
    label,
    value: cell.kind === 'value' ? cell.text : <MissingValue cell={cell} />,
    sub: cell.note,
    marker: column ? <InfoHint label={`About ${label}`}>{column.hint}</InfoHint> : undefined,
  };
}

function unnamedSegments(detail: CommerceProductDetail): FigureSegment[] {
  const latest = detail.trend.at(-1)?.date;
  return [
    ...(['visibility', 'appearances'] as const).map((key) => kpiSegment(detail, key)),
    { key: 'runs', label: 'Prompt runs checked', value: formatCount(detail.executions) },
    {
      key: 'latest',
      label: 'Latest prompt run',
      value: latest ? formatShortDate(latest) : <Absence state="none" />,
    },
  ];
}

function ProductKpis({ detail }: Readonly<{ detail: CommerceProductDetail }>) {
  return (
    <FigureStrip
      label="Product metrics"
      segments={
        detail.answer_total === 0
          ? unnamedSegments(detail)
          : KPIS.map((key) => kpiSegment(detail, key))
      }
    />
  );
}
