import { useQuery, type UseQueryResult } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { useParams } from 'react-router-dom';

import { NotFoundScreen } from '@/components/templates/not-found-screen';
import { RecordPage } from '@/components/templates/record-page';
import { AppGrid } from '@/components/ui/app-grid';
import { ClampText } from '@/components/ui/clamp-text';
import { FigureStrip } from '@/components/ui/figure-strip';
import { InfoHint } from '@/components/ui/info-hint';
import { Inline, Stack } from '@/components/ui/layout';
import { readErrorProps } from '@/components/ui/notice';
import { ProductImage } from '@/components/ui/product-image';
import type { LoadingShape } from '@/components/ui/skeleton-block';
import { SectionStack } from '@/components/ui/section';
import { StateBlock } from '@/components/ui/state-block';
import { UrlText } from '@/components/ui/table';
import { TabPanel, TabRow, TabsRoot } from '@/components/ui/tabs';
import { TextLink } from '@/components/ui/text-link';
import { Text } from '@/components/ui/typography';
import type { CommerceCatalog, CommerceProductDetail } from '@citeladder/contracts/commerce-suite';
import { commerceQueries } from '@/lib/api/commerce';
import { isNotFound } from '@/lib/api/errors';
import { promptsQueries } from '@/lib/api/prompts';
import { MessageSquareOff } from '@/lib/icons';
import { stringUrlCodec, useUrlState } from '@/lib/navigation/url-state';
import { useCompetitorDiscovery } from '@/lib/products/competitor-discovery';
import {
  holderCaption,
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

const PRODUCT_LOADING = { kind: 'figures', count: 6 } satisfies LoadingShape;

const KPIS = [
  'visibility',
  'win_rate',
  'position',
  'appearances',
  'mentioned_price',
  'rating',
  'catalog_price',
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

function ProductReadState({ read, trail }: Readonly<{ read: UseQueryResult; trail: Trail }>) {
  return (
    <RecordPage trail={trail}>
      {read.isError ? (
        <StateBlock
          kind="error"
          {...readErrorProps(read)}
          title="Couldn't load this product"
          fallback="This product could not be loaded."
        />
      ) : (
        <StateBlock kind="loading" label="Loading product" shape={PRODUCT_LOADING} />
      )}
    </RecordPage>
  );
}

export function ProductDetailScreen() {
  const { targetId = '' } = useParams();
  const projectScope = useProjectScope();
  const scope = useProductScopeFilters();
  const catalog = useQuery(commerceQueries.catalog(projectScope));
  const trail = trailFrom(scope.filters);
  if (catalog.isError || !catalog.data) return <ProductReadState read={catalog} trail={trail} />;
  const category = catalog.data.categories.find((row) => row.id === targetId);
  if (category) return <CategorySetup category={category} trail={trail} />;
  return <ProductPage key={targetId} holderId={targetId} scope={scope} trail={trail} />;
}

function CategorySetup({
  category,
  trail,
}: Readonly<{ category: CommerceCatalog['categories'][number]; trail: Trail }>) {
  const projectScope = useProjectScope();
  const { projectId } = projectScope;
  const competitors = useQuery(commerceQueries.competitors(projectScope));
  const buyerPrompts = useQuery(commerceQueries.buyerPrompts(projectScope));
  const discovery = useCompetitorDiscovery(projectId);
  return (
    <RecordPage title={category.name} trail={trail}>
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
}: Readonly<{
  holderId: string;
  scope: ReturnType<typeof useProductScopeFilters>;
  trail: Trail;
}>) {
  const projectScope = useProjectScope();
  const detail = useQuery(
    commerceQueries.productDetail(projectScope, holderId, productScopeSearch(scope.filters)),
  );
  const promptSets = useQuery(promptsQueries.sets(projectScope));
  const engines = useEngineCatalog();
  const [tab, setTab] = useUrlState('tab', tabCodec);
  if (isNotFound(detail.error)) return <NotFoundScreen />;
  if (detail.isError || !detail.data) return <ProductReadState read={detail} trail={trail} />;
  const data = detail.data;
  const { product } = data;
  const { catalog } = product;
  const tabs = TABS.filter((value) => value !== 'catalog' || catalog);
  const shown = tabs.includes(tab) ? tab : 'overview';
  const page = (notices: ReactNode, actions: ReactNode) => (
    <TabsRoot value={shown} onValueChange={setTab}>
      <RecordPage
        title={product.name}
        trail={trail}
        busy={detail.isFetching}
        actions={actions}
        tabs={
          <TabRow
            ariaLabel="Product views"
            items={tabs.map((value) => ({ value, label: TAB_LABELS[value] }))}
          />
        }
        filters={{
          filters: productScopeFilters({
            scope,
            engines,
            promptSets: promptSets.data?.prompt_sets ?? [],
          }),
        }}
        identity={<ProductIdentity product={product} notices={notices} />}
      >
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
  if (detail.answer_total === 0)
    return (
      <StateBlock
        kind="empty"
        icon={MessageSquareOff}
        heading={`Not named in any prompt in the last ${detail.window_days} days`}
      />
    );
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

function ProductIdentity({
  product,
  notices,
}: Readonly<{ product: CommerceProductDetail['product']; notices: ReactNode }>) {
  return (
    <>
      <Inline gap="item" align="start">
        {product.image_url ? <ProductImage src={product.image_url} /> : null}
        <Stack gap="compact" box="shrink">
          {product.description ? <ClampText text="body">{product.description}</ClampText> : null}
          {product.kind === 'owned' && product.url ? (
            <TextLink variant="external" href={product.url} text="caption" box="row-full">
              <UrlText url={product.url} />
            </TextLink>
          ) : (
            <Text variant="caption">{holderCaption(product)}</Text>
          )}
        </Stack>
      </Inline>
      {notices}
    </>
  );
}

function ProductKpis({ detail }: Readonly<{ detail: CommerceProductDetail }>) {
  return (
    <FigureStrip
      label="Product metrics"
      segments={KPIS.map((key) => {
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
      })}
    />
  );
}
