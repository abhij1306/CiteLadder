import { AppGrid } from '@/components/ui/app-grid';
import { FactList, type Fact } from '@/components/ui/facts';
import { SectionContent, SectionStack, TitledSection } from '@/components/ui/section';
import { Value } from '@/components/ui/value';
import type { CommerceProductDetail } from '@citeladder/contracts/commerce-suite';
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
  'catalog_brand',
  'description_chars',
  'category_depth',
  'image_count',
  'ai_revenue',
] as const satisfies readonly ProductRowColumn[];

const text = (label: string, value: string): Fact => ({
  label,
  value: <Value value={value || null} absent="not_set" />,
});

function listingFacts(detail: CommerceProductDetail, catalog: Catalog): Fact[] {
  return [
    text('SKU', catalog.sku),
    text('GTIN', catalog.gtin),
    text('MPN', catalog.mpn),
    text('Categories', catalog.categories.join(', ')),
    ...LISTING_COLUMNS.map((key): Fact => {
      const cell = productCell(detail.product, key, detail.revenue_currency);
      return {
        key,
        label: PRODUCT_COLUMNS.find((column) => column.key === key)?.label ?? key,
        value: cell.kind === 'value' ? cell.text : <MissingValue cell={cell} />,
      };
    }),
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
              layout="ruled"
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
