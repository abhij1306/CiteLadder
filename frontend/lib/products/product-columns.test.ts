import { describe, expect, it } from 'vite-plus/test';

import type { CommerceProductRow } from '@citeladder/contracts/commerce-suite';

import { productCell, productCsv } from './product-columns';

const road: CommerceProductRow = {
  holder_id: '22222222-2222-4222-8222-222222222222',
  kind: 'owned',
  name: 'Acme Road Runner',
  brand: 'Acme',
  url: 'https://shop.example/products/road',
  category_ids: [],
  visibility: 0.75,
  appearances: 3,
  ordered_appearances: 3,
  win_rate: null,
  position: null,
  mentioned_price: { median: 99.5, currency: 'EUR', quoted: 1, other_currency: 0 },
  catalog_price: null,
  merchants: [{ domain: 'runnerstore.com', count: 2 }],
  feed: { gtin: true, brand: false, description_chars: 1240, category_depth: 3, image_count: 0 },
  ai_revenue: null,
  merchant_issues: null,
};

describe('productCsv', () => {
  it('exports the shown columns, leaving a missing value empty rather than a word', () => {
    expect(
      productCsv([road], ['visibility', 'win_rate', 'mentioned_price', 'merchants'], null),
    ).toEqual({
      headers: [
        'Product',
        'Brand',
        'Holder',
        'URL',
        'Visibility',
        'Win rate',
        'Mentioned price',
        'Merchants',
      ],
      rows: [
        [
          'Acme Road Runner',
          'Acme',
          'Your product',
          'https://shop.example/products/road',
          '75.0%',
          '',
          '€99.50',
          'runnerstore.com (2)',
        ],
      ],
    });
  });

  it('keeps the count of quotes in other currencies, with or without a median', () => {
    const quotedAbroad = (median: number | null): CommerceProductRow => ({
      ...road,
      mentioned_price: {
        median,
        currency: 'EUR',
        quoted: median === null ? 0 : 1,
        other_currency: 2,
      },
    });
    expect(
      productCsv([quotedAbroad(99.5), quotedAbroad(null)], ['mentioned_price'], null).rows,
    ).toEqual([
      [
        'Acme Road Runner',
        'Acme',
        'Your product',
        'https://shop.example/products/road',
        '€99.50 (+2 in other currencies)',
      ],
      [
        'Acme Road Runner',
        'Acme',
        'Your product',
        'https://shop.example/products/road',
        '(+2 in other currencies)',
      ],
    ]);
  });
});

describe('productCell feed signals', () => {
  it('shows raw catalog values, a real zero image count, unknown images and nothing for competitors', () => {
    const cells = (row: CommerceProductRow) =>
      (
        ['gtin', 'catalog_brand', 'description_chars', 'category_depth', 'image_count'] as const
      ).map((key) => productCell(row, key, null));
    const value = (text: string) => ({ kind: 'value', text });
    expect(cells(road)).toEqual([
      value('Yes'),
      value('No'),
      value('1,240'),
      value('3'),
      value('0'),
    ]);
    expect(
      productCell({ ...road, feed: { ...road.feed!, image_count: null } }, 'image_count', null),
    ).toEqual({ kind: 'missing', state: 'unknown' });
    expect(cells({ ...road, kind: 'approved_competitor', feed: null })).toEqual(
      Array(5).fill({ kind: 'missing', state: 'not_applicable' }),
    );
  });
});

describe('productCell mentioned price', () => {
  const priced = (
    mentioned: Pick<CommerceProductRow['mentioned_price'], 'median' | 'quoted'>,
    appearances = 3,
  ): CommerceProductRow => ({
    ...road,
    appearances,
    mentioned_price: { ...road.mentioned_price, ...mentioned },
  });

  it('says a price no answer quoted is not mentioned, never $0.00, and keeps a real zero', () => {
    expect(productCell(priced({ median: 0, quoted: 0 }), 'mentioned_price', null)).toEqual({
      kind: 'missing',
      state: 'not_mentioned',
    });
    expect(productCell(priced({ median: null, quoted: 0 }), 'mentioned_price', null)).toEqual({
      kind: 'missing',
      state: 'not_mentioned',
    });
    expect(productCell(priced({ median: 0, quoted: 2 }), 'mentioned_price', null)).toEqual({
      kind: 'value',
      text: '€0.00',
    });
    expect(productCell(priced({ median: null, quoted: 0 }, 0), 'mentioned_price', null)).toEqual({
      kind: 'missing',
      state: 'unavailable',
    });
    const abroad = { ...priced({ median: null, quoted: 0 }) };
    abroad.mentioned_price = { ...abroad.mentioned_price, other_currency: 2 };
    expect(productCell(abroad, 'mentioned_price', null)).toEqual({
      kind: 'missing',
      state: 'unavailable',
      note: '+2 in other currencies',
    });
  });

  it('keeps zero Merchant Center issues apart from a product with no Merchant Center status', () => {
    expect(
      [0, 3, null].map((issues) =>
        productCell({ ...road, merchant_issues: issues }, 'merchant_issues', null),
      ),
    ).toEqual([
      { kind: 'value', text: '0' },
      { kind: 'value', text: '3' },
      { kind: 'missing', state: 'unavailable' },
    ]);
    expect(
      productCell(
        { ...road, kind: 'approved_competitor', merchant_issues: null },
        'merchant_issues',
        null,
      ),
    ).toEqual({ kind: 'missing', state: 'not_applicable' });
  });
});

describe('productCell purchase revenue', () => {
  it('prints a measured zero in the property currency and keeps unavailable and competitors apart', () => {
    const owned = (ai_revenue: number | null) => ({ ...road, ai_revenue });
    expect([
      productCell(owned(0), 'ai_revenue', 'USD'),
      productCell(owned(12.5), 'ai_revenue', 'USD'),
      productCell(owned(null), 'ai_revenue', 'USD'),
      productCell(owned(12.5), 'ai_revenue', null),
      productCell({ ...owned(null), kind: 'approved_competitor' }, 'ai_revenue', 'USD'),
    ]).toEqual([
      { kind: 'value', text: '$0.00' },
      { kind: 'value', text: '$12.50' },
      { kind: 'missing', state: 'unavailable' },
      { kind: 'missing', state: 'unavailable' },
      { kind: 'missing', state: 'not_applicable' },
    ]);
  });
});
