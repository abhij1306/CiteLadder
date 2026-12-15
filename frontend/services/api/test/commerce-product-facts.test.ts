import { describe, expect, it } from 'vitest';
import { excludedPage, productFacts, readFacts } from '../src/commerce/projection-facts.ts';
import { storedFacts } from './site-health-fixtures.ts';

const stored = (override: Record<string, unknown>) => readFacts(storedFacts(override));

describe('catalog facts read from one crawled page', () => {
  it.each([
    [
      'Sale Price C$ 145.95 Original price: C$ 230.00',
      '/CA/en_CA/daikanyama/S20951.html',
      '',
      [145.95, null, 230, 'CAD'],
    ],
    ['$119.00', '/CA/en_CA/big-kids-hurricane-kdz/SK267.html', '', [119, null, null, 'CAD']],
    ['$34.95', '/en/big-kids-hurricane-kdz/SK267.html', 'en-US', [34.95, null, null, 'USD']],
    ['$34.95', '/en/big-kids-hurricane-kdz/SK267.html', '', [34.95, null, null, '']],
    [
      'Sale Price $35.95 Original price: $60.00',
      '/en/kinvara-14/SK1.html',
      'en-US',
      [35.95, null, 60, 'USD'],
    ],
    ['$25 - $30', '/en/socks/S1.html', 'en-US', [25, 30, null, 'USD']],
    ['$80–100', '/en/socks/S1.html', 'en-US', [80, 100, null, 'USD']],
    ['$80 to 100', '/en/socks/S1.html', 'en-US', [80, 100, null, 'USD']],
    ['$0.00', '/en/travel-value-bundle/S1.html', 'en-US', [null, null, null, 'USD']],
  ])(
    'reads %j on %s as the selling price, range, list price and currency',
    (visible, path, language, expected) => {
      const projected = productFacts(
        stored({
          title: 'Hurricane KDZ',
          commerce: { visible_price: visible },
          accessibility: { document_language: language },
        }),
        `https://www.saucony.com${path}`,
      );
      const [page] = projected.values.variants;
      expect([page!.price, page!.price_max, page!.list_price, projected.values.currency]).toEqual(
        expected,
      );
    },
  );
  it('reads every structured offer, an aggregate low and high and a list price, and no zero price', () => {
    const offered = (product: Record<string, unknown>, visible = '') =>
      productFacts(
        stored({
          title: 'Ridge Wallet',
          structured_data: { product: { price_currency: ['USD'], ...product } },
          commerce: { visible_price: visible },
        }),
        'https://www.saucony.com/CA/en_CA/p',
      ).values;
    const ranged = offered({ price: ['99', '95', '295'], list_price: ['350'] });
    expect([
      ranged.price,
      ranged.variants[0]!.price_max,
      ranged.variants[0]!.list_price,
      ranged.currency,
    ]).toEqual([95, 295, 350, 'USD']);
    expect(offered({ price: ['0', ''] }, '$12.00').price).toBe(12);
    expect(offered({ price: ['0'] }).price).toBeNull();
    const invalid = productFacts(
      stored({
        title: 'Ridge Wallet',
        structured_data: { product: { price_currency: ['dollars'] } },
        commerce: { visible_price: 'C$ 99.00' },
      }),
      'https://www.saucony.com/CA/en_CA/p',
    );
    expect([invalid.values.currency, invalid.evidencePaths.currency]).toEqual([
      'CAD',
      'commerce.visible_price',
    ]);
  });
  it('keeps sub-brand lines, gender lines and single variant titles apart', () => {
    const named = (title: string, brand = 'Saucony') =>
      productFacts(
        stored({ title, structured_data: { product: { name: [title], sku: ['S1'] } } }),
        'https://www.saucony.com/en/p',
        brand,
      ).values;
    expect(named('Saucony Originals - Jazz 81 - Navy').name).toBe('Saucony Originals - Jazz 81');
    expect(named('Saucony Originals - Shadow 6000').name).toBe('Saucony Originals - Shadow 6000');
    expect(named("Ride 17 - Men's - Black").name).toBe("Ride 17 - Men's");
    expect(named("Ride 17 - Women's").name).toBe("Ride 17 - Women's");
    expect(named("Men's Tree Runner - Navy").name).toBe("Men's Tree Runner");
    expect(named('Laundry Bag - Laundry Bag', 'Ridge').variants[0]!.title).toBe('Laundry Bag');
    expect(named('Daily Driver Kit - Matte Olive - Matte Olive', 'Ridge').variants[0]!.title).toBe(
      'Daily Driver Kit - Matte Olive',
    );
  });
  it("keeps another brand a page names and gives the project's brand only to a page naming none", () => {
    const branded = (brand: string[]) =>
      productFacts(
        stored({
          title: 'Air Max 90',
          structured_data: { product: { name: ['Air Max 90'], brand, sku: ['S1'] } },
        }),
        'https://store.example/products/air-max-90',
        'Ridge',
      ).values.brand;
    expect([branded(['Nike']), branded(['The Ridge Wallet']), branded([])]).toEqual([
      'Nike',
      'Ridge',
      'Ridge',
    ]);
  });
  it.each([
    ['https://ridge.com/collections/carbon', '3K WEAVE', 'collection'],
    ['https://ridge.com/products/test-card', 'Ridge Wallet - Test Card', 'hidden'],
    ['https://ridge.com/products/ring-pdp-test', '[HIDE]', 'hidden'],
    ['https://ridge.com/products/gift-card', 'E-Gift Card', 'hidden'],
    ['https://www.saucony.com/en/egift-card/11943Z.html', 'eGift Card', 'hidden'],
    ['https://ridge.com/products/reshipment-payment', 'Reshipment Payment', 'hidden'],
    ['https://ridge.com/products/personalization-charge', 'Personalization Charge', 'hidden'],
    ['https://ridge.com/products/aluminum-gunmetal', 'Ridge Wallet - Aluminum Gunmetal', null],
    ['https://ridge.com/collections/wallets/products/aluminum-gunmetal', 'Ridge Wallet', null],
  ])('classifies %s titled %j as %s', (url, title, expected) => {
    const facts = stored({ title, structured_data: { product: { name: [title], price: ['40'] } } });
    expect(excludedPage(facts, url, productFacts(facts, url, 'Ridge').values)).toBe(expected);
  });
  it('takes the product image the page states, resolved against the fetched page, from Open Graph before Twitter', () => {
    const cdn = 'https://cdn.example.com/ride-19.jpg';
    const shop = 'https://shop.example.com';
    const cases: [Record<string, string>, Record<string, string>, string][] = [
      [{ 'og:image': cdn }, {}, cdn],
      [{ 'og:image': '/medias/a.jpg?context=bWFz' }, {}, `${shop}/medias/a.jpg?context=bWFz`],
      [{ 'og:image': '//cdn.example.com/ride-19.jpg' }, {}, cdn],
      [{ 'og:image': 'images/a.jpg' }, {}, `${shop}/shoes/images/a.jpg`],
      [{ 'og:image': 'data:image/png;base64,AAAA' }, {}, ''],
      [
        { 'og:image': 'data:image/png;base64,AAAA', 'og:image:secure_url': '/a.jpg' },
        {},
        `${shop}/a.jpg`,
      ],
      [{ 'og:image:url': cdn }, {}, cdn],
      [{ 'og:type': 'product' }, { 'twitter:image': '/c.jpg' }, `${shop}/c.jpg`],
      [{ 'og:image': cdn }, { 'twitter:image': '/c.jpg' }, cdn],
      [{ 'og:image': `https://cdn.example.com/${'a'.repeat(2048)}.jpg` }, {}, ''],
      [{ 'og:type': 'product' }, {}, ''],
    ];
    const page = `${shop}/shoes/ride-19`;
    for (const [open_graph, twitter, image] of cases)
      expect(
        productFacts(
          stored({ title: 'Ride 19', open_graph, twitter, delivery: { final_url: page } }),
          page,
        ).values.image_url,
      ).toBe(image);
    expect(
      productFacts(
        stored({
          title: 'Ride 19',
          open_graph: { 'og:image': 'images/a.jpg' },
          delivery: { final_url: `${shop}/collections/road/products/ride-19` },
        }),
        `${shop}/products/ride-19`,
      ).values.image_url,
    ).toBe(`${shop}/collections/road/products/images/a.jpg`);
  });
  it('takes the stated product images first and skips the site default tag image and the page itself', () => {
    const page = 'https://shop.example.com/products/ride-19';
    const tag = 'https://cdn.example.com/og.jpg';
    const image = (product: Record<string, unknown>, open_graph: Record<string, string>) =>
      productFacts(
        stored({
          title: 'Ride 19',
          structured_data: { product },
          open_graph,
          delivery: { final_url: page },
        }),
        page,
      ).values.image_url;
    const siteDefault = {
      'og:image': tag,
      'og:title': 'Shop Example',
      'og:site_name': 'shop example',
    };
    expect([
      image({ images: ['/files/ride-19.jpg', '/files/side.jpg'] }, { 'og:image': tag }),
      image({ images: [page, 'data:image/png;base64,AAAA'] }, { 'og:image': tag }),
      image({}, siteDefault),
      image({}, { ...siteDefault, 'og:title': 'Ride 19' }),
      image({ images: ['/files/ride-19.jpg'] }, siteDefault),
    ]).toEqual([
      'https://shop.example.com/files/ride-19.jpg',
      tag,
      '',
      tag,
      'https://shop.example.com/files/ride-19.jpg',
    ]);
  });
  it.each([
    [['4006381333932', '4006381333931'], '4006381333931'],
    [['036000291452'], '036000291452'],
    [['96385074'], '96385074'],
    [['4006381333932'], ''],
    [['12345', 'A4006381333931'], ''],
  ])('publishes the first gtin of %j with a passing GS1 check digit: %j', (gtin, expected) => {
    const facts = stored({ title: 'Ride 19', structured_data: { product: { gtin } } });
    expect(productFacts(facts, 'https://shop.example.com/p').values.gtin).toBe(expected);
  });
  it.each([
    [['https://schema.org/InStock'], {}, {}, ['InStock']],
    [['http://schema.org/OutOfStock', '//schema.org/OutOfStock'], {}, {}, ['OutOfStock']],
    [['schema:PreOrder', 'instock'], {}, {}, ['PreOrder', 'InStock']],
    [
      ['Sold out', 'pre-order', 'Backorder', 'in stock'],
      {},
      {},
      ['SoldOut', 'PreOrder', 'BackOrder', 'InStock'],
    ],
    [['Ships in 2 weeks'], {}, {}, ['Ships in 2 weeks']],
    [['InStock'], { 'product:availability': 'out of stock' }, {}, ['InStock']],
    [
      [],
      { 'product:availability': 'out of stock' },
      { 'og:availability': 'instock' },
      ['OutOfStock'],
    ],
    [[], {}, { 'og:availability': 'instock' }, ['InStock']],
    [[], {}, {}, undefined],
  ])(
    'reads availability %j, meta %j and og %j as %j',
    (availability, product_meta, open_graph, expected) => {
      const facts = stored({
        title: 'Ride 19',
        structured_data: { product: { availability } },
        product_meta,
        open_graph,
      });
      expect(
        productFacts(facts, 'https://shop.example.com/p').values.attributes.availability,
      ).toEqual(expected);
    },
  );
  it.each([
    [
      {
        'product:sale_price:amount': '80',
        'product:original_price:amount': '120',
        'product:price:amount': '100',
        'product:price:currency': 'eur',
      },
      {},
      [
        80,
        120,
        'EUR',
        'product_meta.product:sale_price:amount',
        'product_meta.product:price:currency',
      ],
    ],
    [
      { 'product:sale_price:amount': '80', 'product:price:amount': '100' },
      { 'og:price:currency': 'GBP' },
      [80, 100, 'GBP', 'product_meta.product:sale_price:amount', 'open_graph.og:price:currency'],
    ],
    [
      {
        'product:sale_price:amount': '80',
        'product:sale_price_dates:end': '2026-12-01',
        'product:price:amount': '100',
      },
      {},
      [100, null, 'USD', 'product_meta.product:price:amount', 'commerce.visible_price'],
    ],
    [
      {},
      { 'og:price:amount': '45.5', 'og:price:currency': 'CAD' },
      [45.5, null, 'CAD', 'open_graph.og:price:amount', 'open_graph.og:price:currency'],
    ],
    [{}, {}, [90, null, 'USD', 'commerce.visible_price', 'commerce.visible_price']],
  ])(
    'reads meta prices %j and %j before the visible price',
    (product_meta, open_graph, expected) => {
      const projected = productFacts(
        stored({
          title: 'Ride 19',
          product_meta,
          open_graph,
          commerce: { visible_price: '$90.00' },
          accessibility: { document_language: 'en-US' },
        }),
        'https://www.saucony.com/en/p',
      );
      const [page] = projected.values.variants;
      expect([
        projected.values.price,
        page!.list_price,
        projected.values.currency,
        projected.evidencePaths.price,
        projected.evidencePaths.currency,
      ]).toEqual(expected);
    },
  );
  it('keeps the structured price over meta prices and takes the meta currency when structured data states none', () => {
    const projected = productFacts(
      stored({
        title: 'Ride 19',
        structured_data: { product: { price: ['60'] } },
        product_meta: { 'product:price:amount': '100', 'product:price:currency': 'USD' },
      }),
      'https://www.saucony.com/en/p',
    );
    expect([
      projected.values.price,
      projected.values.currency,
      projected.evidencePaths.price,
      projected.evidencePaths.currency,
    ]).toEqual([60, 'USD', 'structured_data.product.price', 'product_meta.product:price:currency']);
  });
  it.each([
    [
      {},
      ['Saucony', 'S2-1', 'product_meta.product:brand', 'product_meta.product:retailer_item_id'],
    ],
    [
      { brand: ['Nike'], sku: ['N1'] },
      ['Nike', 'N1', 'structured_data.product.brand', 'structured_data.product.sku'],
    ],
  ])('takes brand and SKU from %j before the product meta tags', (product, expected) => {
    const projected = productFacts(
      stored({
        title: 'Ride 19',
        structured_data: { product },
        product_meta: { 'product:brand': 'Saucony', 'product:retailer_item_id': 'S2-1' },
      }),
      'https://shop.example.com/p',
    );
    expect([
      projected.values.brand,
      projected.values.sku,
      projected.evidencePaths.brand,
      projected.evidencePaths.sku,
    ]).toEqual(expected);
    const unstated = productFacts(stored({ title: 'Ride 19' }), 'https://shop.example.com/p');
    expect([unstated.values.brand, unstated.values.sku, unstated.evidencePaths.sku]).toEqual([
      '',
      '',
      undefined,
    ]);
  });
  it('stores the stated rating, review count, colour, material, gender, condition and product id', () => {
    const attributes = (product: Record<string, unknown>, product_meta = {}) =>
      productFacts(
        stored({ title: 'Ride 19', structured_data: { product }, product_meta }),
        'https://shop.example.com/p',
      ).values.attributes;
    expect(
      attributes({
        rating: ['4.6'],
        review_count: ['128'],
        color: ['Navy'],
        material: ['Mesh'],
        gender: ['Male'],
        condition: ['https://schema.org/NewCondition'],
        product_id: ['P-19'],
      }),
    ).toEqual({
      rating: 4.6,
      review_count: 128,
      color: 'Navy',
      material: 'Mesh',
      gender: 'Male',
      condition: 'NewCondition',
      product_id: 'P-19',
    });
    expect(
      attributes({ rating: ['9'], review_count: ['1.5'], condition: ['Gently worn'] }),
    ).toEqual({ condition: 'Gently worn' });
    expect(attributes({}, { 'product:condition': 'refurbished' })).toEqual({
      condition: 'RefurbishedCondition',
    });
    expect(attributes({})).toEqual({});
  });
  it('keeps a declared list price when the selling price is visible', () => {
    const projected = productFacts(
      stored({
        title: 'Ride 19',
        structured_data: { product: { list_price: ['120'] } },
        commerce: { visible_price: '$90.00' },
        accessibility: { document_language: 'en-US' },
      }),
      'https://www.saucony.com/en/p',
    );
    expect([projected.values.price, projected.values.variants[0]!.list_price]).toEqual([90, 120]);
  });
});
