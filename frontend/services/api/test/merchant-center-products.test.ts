import { describe, expect, it } from 'vitest';

import { catalogItems } from '../src/commerce/catalog-sources.ts';
import {
  feedEntry,
  feedGroupKey,
  merchantProducts,
  storableName,
} from '../src/integrations/merchant-center-products.ts';

const product = {
  name: 'accounts/42/products/en~US~sku-1',
  offerId: 'sku-1',
  productAttributes: {
    title: 'Trail Shoe',
    description: 'Light shoe',
    link: 'https://shop.example/trail',
    imageLink: 'https://shop.example/trail.jpg',
    additionalImageLinks: ['https://shop.example/trail-side.jpg', 'https://shop.example/trail.jpg'],
    brand: 'Cube',
    gtins: ['0001234567890', '0009'],
    mpn: 'TS-1',
    productTypes: ['Shoes > Running'],
    price: { amountMicros: '129990000', currencyCode: 'USD' },
  },
  productStatus: {
    destinationStatuses: [
      { reportingContext: 'SHOPPING_ADS', approvedCountries: ['US'], disapprovedCountries: ['DE'] },
    ],
    itemLevelIssues: [
      {
        code: 'missing_gtin',
        severity: 'DISAPPROVED',
        attribute: 'gtin',
        reportingContext: 'SHOPPING_ADS',
        description: 'Missing GTIN',
        applicableCountries: ['DE'],
      },
      { code: 'new_code', severity: 'SOMETHING_NEW' },
    ],
  },
};

describe('Merchant API products', () => {
  it('parses status and issues per country and skips products without a name or with malformed status', () => {
    expect(() => merchantProducts({ products: {} })).toThrow();
    expect(merchantProducts({}).products).toEqual([]);
    const malformed = {
      ...product,
      name: 'accounts/42/products/en~US~sku-2',
      productStatus: { itemLevelIssues: [product.productStatus.itemLevelIssues[0], null] },
    };
    const parsed = merchantProducts({ products: [product, { offerId: 'no-name' }, malformed] });
    expect(parsed.invalid).toBe(2);
    expect(parsed.products.map((entry) => entry.offerId)).toEqual(['sku-1']);
    expect(parsed.products[0]?.productStatus).toEqual({
      destinationStatuses: [
        { reporting_context: 'SHOPPING_ADS', approved: ['US'], pending: [], disapproved: ['DE'] },
      ],
      itemLevelIssues: [
        {
          code: 'missing_gtin',
          severity: 'disapproved',
          resolution: '',
          attribute: 'gtin',
          reporting_context: 'SHOPPING_ADS',
          description: 'Missing GTIN',
          detail: '',
          documentation: '',
          countries: ['DE'],
        },
        {
          code: 'new_code',
          severity: 'unspecified',
          resolution: '',
          attribute: '',
          reporting_context: '',
          description: '',
          detail: '',
          documentation: '',
          countries: [],
        },
      ],
    });
  });

  it('stores a product name only when it fits both the column and the index key', () => {
    expect(['a'.repeat(1024), 'a'.repeat(1025), 'é'.repeat(1024)].map(storableName)).toEqual([
      true,
      false,
      true,
    ]);
  });

  it('maps products into the Merchant Center feed the catalog importer reads', () => {
    const [parsed] = merchantProducts({ products: [product] }).products;
    const items = catalogItems(
      'merchant_center',
      JSON.stringify({ products: [feedEntry(parsed!)] }),
    );
    expect(items).toEqual([
      expect.objectContaining({
        kind: 'item',
        values: expect.objectContaining({
          name: 'Trail Shoe',
          brand: 'Cube',
          canonical_url: 'https://shop.example/trail',
          image_url: 'https://shop.example/trail.jpg',
          image_count: 2,
          sku: 'sku-1',
          gtin: '0001234567890',
          price: 129.99,
          currency: 'USD',
        }),
      }),
    ]);
  });

  it('groups variants by item group and keeps ungrouped rows apart', () => {
    const [grouped] = merchantProducts({
      products: [{ ...product, productAttributes: { itemGroupId: 'g1' } }],
    }).products;
    const [single] = merchantProducts({ products: [product] }).products;
    expect([feedGroupKey(grouped!, 1), feedGroupKey(single!, 2)]).toEqual(['group:g1', 'row:2']);
  });
});
