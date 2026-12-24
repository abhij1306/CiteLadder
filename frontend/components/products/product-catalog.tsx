import { Absence } from '@/components/ui/absence';
import { AppGrid } from '@/components/ui/app-grid';
import { FactList, type Fact } from '@/components/ui/facts';
import { FullText } from '@/components/ui/full-text';
import { SectionContent, SectionStack, TitledSection } from '@/components/ui/section';
import { UrlText } from '@/components/ui/table';
import { TextLink } from '@/components/ui/text-link';
import { Text } from '@/components/ui/typography';
import type { CommerceProductDetail } from '@citeladder/contracts/commerce-suite';
import { formatCount } from '@/lib/format';
import {
  PRODUCT_COLUMNS,
  productCell,
  type ProductRowColumn,
} from '@/lib/products/product-columns';

import { MerchantCenterPanel } from './merchant-center-panel';
import { ProductActions } from './product-actions';
import { MissingValue } from './products-table';

type Product = CommerceProductDetail['product'];
type Catalog = NonNullable<Product['catalog']>;

const LISTING_COLUMNS = [
  'catalog_price',
  'catalog_rating',
  'catalog_brand',
  'description_chars',
  'category_depth',
  'image_count',
  'ai_revenue',
] as const satisfies readonly ProductRowColumn[];

const text = (label: string, value: string): Fact => ({
  label,
  value: value ? (
    <Text variant="plain" wrap="anywhere">
      {value}
    </Text>
  ) : (
    <Absence state="not_set" />
  ),
});

export const columnFacts = (
  detail: CommerceProductDetail,
  keys: readonly ProductRowColumn[],
): Fact[] =>
  keys.map((key) => {
    const cell = productCell(detail.product, key, detail.revenue_currency);
    return {
      key,
      label: PRODUCT_COLUMNS.find((column) => column.key === key)?.label ?? key,
      value: cell.kind === 'value' ? cell.text : <MissingValue cell={cell} />,
    };
  });

function listingFacts(detail: CommerceProductDetail, catalog: Catalog): Fact[] {
  const { url } = detail.product;
  return [
    {
      label: 'Product URL',
      value: url ? (
        <TextLink variant="external" href={url} box="row-glyph">
          <UrlText url={url} />
        </TextLink>
      ) : (
        <Absence state="not_set" />
      ),
    },
    text('SKU', catalog.sku),
    text('GTIN', catalog.gtin),
    text('MPN', catalog.mpn),
    catalog.categories.length
      ? {
          label: 'Categories',
          value: (
            <FullText more={`Show all ${formatCount(catalog.categories.length)}`}>
              {catalog.categories.join(', ')}
            </FullText>
          ),
        }
      : text('Categories', ''),
    ...columnFacts(detail, LISTING_COLUMNS),
  ];
}

export function ProductCatalog({
  detail,
  catalog,
}: Readonly<{ detail: CommerceProductDetail; catalog: Catalog }>) {
  return (
    <SectionStack>
      <AppGrid layout="pair">
        <TitledSection title="Catalog listing">
          <SectionContent>
            <FactList
              layout="detail"
              label="Catalog listing"
              facts={listingFacts(detail, catalog)}
            />
          </SectionContent>
        </TitledSection>
        <ProductActions detail={detail} />
      </AppGrid>
      <MerchantCenterPanel detail={detail} />
    </SectionStack>
  );
}
