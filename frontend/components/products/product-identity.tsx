import { FactList, type Fact } from '@/components/ui/facts';
import { FullText } from '@/components/ui/full-text';
import { Pressable } from '@/components/ui/pressable';
import { ProductImage } from '@/components/ui/product-image';
import { RecordIdentity } from '@/components/ui/record-identity';
import { TextLink } from '@/components/ui/text-link';
import { Text } from '@/components/ui/typography';
import type { CommerceProductDetail } from '@citeladder/contracts/commerce-suite';
import { formatCount } from '@/lib/format';
import { holderCaption } from '@/lib/products/product-columns';
import { parseAbsoluteHttpUrl } from '@/lib/safe-http-url';

import { columnFacts } from './product-catalog';

type Product = CommerceProductDetail['product'];

const CATEGORIES_SHOWN = 2;

const known = (label: string, value: string): Fact[] =>
  value
    ? [
        {
          label,
          value: (
            <Text variant="body" wrap="anywhere">
              {value}
            </Text>
          ),
        },
      ]
    : [];

function categoryFact(categories: readonly string[], onOpenCatalog: () => void): Fact[] {
  if (!categories.length) return [];
  const more = categories.length - CATEGORIES_SHOWN;
  return [
    {
      label: 'Categories',
      value: (
        <>
          {categories.slice(0, CATEGORIES_SHOWN).join(', ')}
          {more > 0 ? (
            <>
              {' '}
              <Pressable look="jump" box="auto" onClick={onOpenCatalog}>
                and {formatCount(more)} more
              </Pressable>
            </>
          ) : null}
        </>
      ),
    },
  ];
}

export function ProductIdentity({
  detail,
  onOpenCatalog,
}: Readonly<{ detail: CommerceProductDetail; onOpenCatalog: () => void }>) {
  const { product } = detail;
  const { catalog } = product;
  return (
    <RecordIdentity
      label="Product details"
      media={product.image_url ? <ProductImage src={product.image_url} size="record" /> : null}
      lead={<ProductLink product={product} />}
      body={catalog || product.description ? <Description product={product} /> : null}
      facts={
        catalog ? (
          <FactList
            layout="prose"
            label="Key catalog facts"
            facts={[
              ...columnFacts(detail, ['catalog_price']),
              ...known('Brand', product.brand),
              ...known('SKU', catalog.sku),
              ...known('GTIN', catalog.gtin),
              ...known('MPN', catalog.mpn),
              ...categoryFact(catalog.categories, onOpenCatalog),
            ]}
          />
        ) : null
      }
    />
  );
}

function Description({ product }: Readonly<{ product: Product }>) {
  if (!product.description)
    return <Text variant="description">No description in your catalog.</Text>;
  return <FullText more="Show full description">{product.description}</FullText>;
}

function ProductLink({ product }: Readonly<{ product: Product }>) {
  const host = product.kind === 'owned' && parseAbsoluteHttpUrl(product.url)?.host;
  if (!host) return <Text variant="description">{holderCaption(product)}</Text>;
  return (
    <TextLink variant="external" href={product.url} text="description">
      {`View on ${host.replace(/^www\./u, '')}`}
    </TextLink>
  );
}
