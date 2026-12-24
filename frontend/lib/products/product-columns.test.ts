import { describe, expect, it } from 'vite-plus/test';

import type { CommerceProductListRow as CommerceProductRow } from '@citeladder/contracts/commerce-suite';

import { listCell, productCell, productCsv } from './product-columns';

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
  catalog_rating: null,
  rating: { median: 4.75, reviews: 537 },
  merchants: [{ name: 'Runner Store', domain: 'runnerstore.com', count: 2 }],
  feed: { gtin: true, brand: false, description_chars: 1240, category_depth: 3, image_count: 0 },
  ai_revenue: null,
  merchant_issues: null,
  image_url: null,
  summary: '',
  competing: {
    products: [
      {
        holder_id: '44444444-4444-4444-8444-444444444444',
        name: 'Rival Pacer',
        brand: 'Rival',
        website_url: 'https://rival.example/pacer',
      },
    ],
    product_count: 3,
    brands: [{ brand: 'Rival', share: 0.5, website_url: null }],
    brand_count: 1,
  },
  fan_out: { top: 'best road running shoes', total: 4, reported: 3 },
};

describe('listCell context', () => {
  it('stacks the top rivals with the rest counted, and marks a product named beside nothing', () => {
    expect(listCell(road, 'competing_products', null)).toEqual({
      kind: 'marks',
      marks: [{ name: 'Rival', label: 'Rival Pacer', websiteUrl: 'https://rival.example/pacer' }],
      more: 2,
      text: 'Rival Pacer +2 more',
    });
    expect(listCell(road, 'competing_brands', null)).toEqual({
      kind: 'marks',
      marks: [{ name: 'Rival', label: 'Rival 50.0%', websiteUrl: null }],
      more: 0,
      text: 'Rival 50.0%',
    });
    expect(listCell(road, 'fan_out', null)).toEqual({
      kind: 'value',
      text: 'best road running shoes',
      note: '+3',
    });
    const alone = {
      ...road,
      competing: { products: [], product_count: 0, brands: [], brand_count: 0 },
      fan_out: { top: null, total: 0, reported: 2 },
    };
    const keys = ['competing_products', 'competing_brands', 'fan_out'] as const;
    expect(keys.map((key) => listCell(alone, key, null))).toEqual(
      Array(3).fill({ kind: 'missing', state: 'none' }),
    );
    expect(
      listCell({ ...alone, fan_out: { top: null, total: 0, reported: 0 } }, 'fan_out', null),
    ).toEqual({ kind: 'missing', state: 'unavailable' });
    expect(keys.map((key) => listCell({ ...alone, appearances: 0 }, key, null))).toEqual(
      Array(3).fill({ kind: 'missing', state: 'unavailable' }),
    );
    expect(productCsv([road], ['competing_products'], null).rows[0]!.at(-1)).toBe(
      'Rival Pacer +2 more',
    );
  });
});

describe('rating', () => {
  it('shows the median rating with the most reviews, and the missing dash when no answer quoted one', () => {
    const rated = (rating: CommerceProductRow['rating']) =>
      productCell({ ...road, rating }, 'rating', null);
    expect(rated({ median: 4.75, reviews: 537 })).toEqual({
      kind: 'value',
      text: '4.8 (537 reviews)',
    });
    expect(rated({ median: 4, reviews: 1 })).toEqual({ kind: 'value', text: '4.0 (1 review)' });
    expect(rated({ median: 5, reviews: null })).toEqual({ kind: 'value', text: '5.0' });
    expect(rated({ median: null, reviews: null })).toEqual({
      kind: 'missing',
      state: 'unavailable',
    });
  });
});

describe('page rating', () => {
  it('shows what the product page states apart from what answers quote', () => {
    const stated = (catalog_rating: CommerceProductRow['catalog_rating'], kind = road.kind) =>
      productCell({ ...road, kind, catalog_rating }, 'catalog_rating', null);
    expect(stated({ value: 4.2, reviews: 31 })).toEqual({
      kind: 'value',
      text: '4.2 (31 reviews)',
    });
    expect(stated({ value: 0, reviews: null })).toEqual({ kind: 'value', text: '0.0' });
    expect(stated(null)).toEqual({ kind: 'missing', state: 'unknown' });
    expect(stated(null, 'approved_competitor')).toEqual({
      kind: 'missing',
      state: 'not_applicable',
    });
  });
});

describe('productCsv', () => {
  it('exports the shown columns, leaving a missing value empty rather than a word', () => {
    expect(
      productCsv(
        [road],
        ['visibility', 'win_rate', 'mentioned_price', 'rating', 'merchants'],
        null,
      ),
    ).toEqual({
      headers: [
        'Product',
        'Brand',
        'Holder',
        'URL',
        'Visibility',
        'Win rate',
        'Mentioned price',
        'Rating',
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
          '4.8 (537 reviews)',
          'Runner Store (2)',
        ],
      ],
    });
  });

  it('keeps the count of quotes in other or unknown currencies, with or without a median', () => {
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
        '€99.50 (+2 in other or unknown currencies)',
      ],
      [
        'Acme Road Runner',
        'Acme',
        'Your product',
        'https://shop.example/products/road',
        '(+2 in other or unknown currencies)',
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

  it('says a mentioned product with no price quoted has none, never $0.00, and keeps a real zero', () => {
    expect(productCell(priced({ median: 0, quoted: 0 }), 'mentioned_price', null)).toEqual({
      kind: 'missing',
      state: 'none',
    });
    expect(productCell(priced({ median: null, quoted: 0 }), 'mentioned_price', null)).toEqual({
      kind: 'missing',
      state: 'none',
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
      note: '+2 in other or unknown currencies',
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
