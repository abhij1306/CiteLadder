import { AppGrid } from '@/components/ui/app-grid';
import { FactList } from '@/components/ui/facts';
import { Stack } from '@/components/ui/layout';
import { SectionContent, SectionStack, TitledSection } from '@/components/ui/section';
import { Text } from '@/components/ui/typography';
import type { CommerceProductDetail } from '@citeladder/contracts/commerce-suite';
import { formatCount } from '@/lib/format';
import type { ProductScopeFilters } from '@/lib/products/product-filters';

import { ProductActions } from './product-actions';
import { columnFacts } from './product-catalog';
import { ProductPrompts } from './product-prompts';

const RECORD_COLUMNS = [
  'gtin',
  'catalog_brand',
  'description_chars',
  'category_depth',
  'image_count',
] as const;

type Copy = Readonly<{ title: string; found: string }>;

function outcomeCopy({ executions, window_days }: CommerceProductDetail, narrowed: boolean): Copy {
  const period = `in the last ${window_days} days${narrowed ? ' with these filters' : ''}`;
  if (executions === 0)
    return {
      title: `No prompt runs ${period}`,
      found: 'Nothing was checked, so its visibility is not measured.',
    };
  const checked =
    executions === 1
      ? 'The one prompt run checked did not name it.'
      : `None of the ${formatCount(executions)} prompt runs checked named it.`;
  return { title: `Not named ${period}`, found: checked };
}

export function ProductNotNamed({
  detail,
  scope,
}: Readonly<{ detail: CommerceProductDetail; scope: ProductScopeFilters }>) {
  const { product, prompts, executions } = detail;
  const copy = outcomeCopy(detail, Boolean(scope.engine ?? scope.promptSet));
  const untargeted = product.kind === 'owned' && executions > 0 && prompts.length === 0;
  return (
    <SectionStack>
      <AppGrid layout="pair">
        <SectionStack>
          <TitledSection title={copy.title}>
            <SectionContent>
              <Stack>
                <Text variant="body">{copy.found}</Text>
                {untargeted ? (
                  <Text variant="body">
                    None of them came from a prompt written for this product or its categories.
                  </Text>
                ) : null}
              </Stack>
            </SectionContent>
          </TitledSection>
          {product.kind === 'owned' ? <ProductActions detail={detail} /> : null}
        </SectionStack>
        {product.feed ? (
          <TitledSection title="Catalog completeness">
            <SectionContent>
              <FactList
                layout="ruled"
                label="Catalog completeness"
                facts={columnFacts(detail, RECORD_COLUMNS)}
              />
            </SectionContent>
          </TitledSection>
        ) : null}
      </AppGrid>
      {prompts.length ? <ProductPrompts detail={detail} /> : null}
    </SectionStack>
  );
}
