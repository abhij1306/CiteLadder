import { describe, expect, it } from 'vitest';

import { extractPageFacts } from '../src/site-health/analysis/facts.ts';

const facts = (html: string, url: string) =>
  extractPageFacts(Buffer.from(html), { finalUrl: url, contentType: 'text/html', statusCode: 200 });

describe('catalog facts a crawled product page gives', () => {
  it('reads every offer, an aggregate low and high price, a list price and the product group', () => {
    const jsonLd = (product: Record<string, unknown>) =>
      facts(
        `<html><head><script type="application/ld+json">${JSON.stringify({
          '@context': 'https://schema.org',
          '@type': 'Product',
          name: 'Ridge Wallet',
          sku: 'RW',
          ...product,
        })}</script></head><body><main><h1>Ridge Wallet</h1></main></body></html>`,
        'https://ridge.com/products/aluminum-gunmetal',
      ).structured_data.product;
    const offered = jsonLd({
      isVariantOf: { '@type': 'ProductGroup', productGroupID: 'RW-GROUP' },
      offers: [
        { '@type': 'Offer', price: '99', priceCurrency: 'USD' },
        {
          '@type': 'Offer',
          price: '95',
          priceCurrency: 'USD',
          priceSpecification: {
            '@type': 'UnitPriceSpecification',
            priceType: 'https://schema.org/ListPrice',
            price: '125',
          },
        },
      ],
    });
    expect([offered.price, offered.list_price, offered.price_currency, offered.group_id]).toEqual([
      ['99', '95'],
      ['125'],
      ['USD'],
      ['RW-GROUP'],
    ]);
    expect(
      jsonLd({
        offers: {
          '@type': 'AggregateOffer',
          lowPrice: '48',
          highPrice: '295',
          priceCurrency: 'USD',
        },
      }).price,
    ).toEqual(['48', '295']);
  });

  it("reads the visible price from the product's price element, never from a shipping banner", () => {
    const shown = (body: string) =>
      facts(
        `<html><body><main><div class="announcement-bar">Free Shipping on orders $99+ See more details</div>
        <h1>Fortify 6" Short</h1>${body}</main></body></html>`,
        'https://www.saucony.com/CA/en_CA/fortify-6-inch-short/57984W.html',
      ).commerce;
    expect(shown('<p>Lightweight running short.</p>')).toMatchObject({
      visible_price: '',
      visible_list_price: '',
    });
    expect(
      shown(
        '<div class="product-price"><span class="sales">Sale Price C$ 35.95</span> <s class="strike-through">Original price: C$ 60.00</s></div>',
      ),
    ).toMatchObject({
      visible_price: 'Sale Price C$ 35.95',
      visible_list_price: 'Original price: C$ 60.00',
    });
    expect(
      shown('<div><s><span class="price">$60.00</span></s> <span class="price">$35.00</span></div>')
        .visible_price,
    ).toBe('$35.00');
    expect(
      shown('<span class="shipping-price">$9.99</span> <span class="price">$35.00</span>')
        .visible_price,
    ).toBe('$35.00');
  });
});

const ld = (...blocks: unknown[]) =>
  blocks
    .map(
      (block) =>
        `<script type="application/ld+json">${typeof block === 'string' ? block : JSON.stringify(block)}</script>`,
    )
    .join('');
const page = (head: string) =>
  facts(
    `<html><head>${head}</head><body><main><h1>Trail Shoe</h1></main></body></html>`,
    'https://shop.example/products/trail-shoe',
  );
const product = (fields: Record<string, unknown>) =>
  page(ld({ '@context': 'https://schema.org', '@type': 'Product', name: 'Trail Shoe', ...fields }))
    .structured_data.product;

describe('product facts structured data and product meta tags give', () => {
  it('repairs a JSON-LD block JSON.parse rejects and still counts one past repair', () => {
    const repaired = page(
      ld(
        '{"@type": "Product", "name": "Trail Shoe", "description": "Light.\nGrippy.", "gtin13": 0745114652584, "weight": 01.5, "sku": "TS-1", "offers": {"@type": "Offer", "price": "89",},}',
        '{"@type": "Product", "name": ',
      ),
    ).structured_data;
    expect([
      repaired.product.gtin,
      repaired.product.description,
      repaired.product.price,
      repaired.invalid_json_ld_count,
    ]).toEqual([['0745114652584'], ['Light.\nGrippy.'], ['89'], 1]);
  });

  it('reads offers, brand and images a Product references by @id from another block', () => {
    const referenced = page(
      ld(
        {
          '@type': 'Product',
          name: 'Trail Shoe',
          sku: 'TS-1',
          offers: { '@id': '#offer' },
          brand: { '@id': '#brand' },
          image: [{ '@id': '#primaryimage' }, '/img/side.jpg'],
        },
        {
          '@graph': [
            { '@type': 'Offer', '@id': '#offer', price: '49', priceCurrency: 'EUR' },
            { '@type': 'Brand', '@id': '#brand', name: 'Northpeak' },
            {
              '@type': 'ImageObject',
              '@id': '#primaryimage',
              url: 'https://cdn.example/front.jpg',
            },
          ],
        },
      ),
    ).structured_data;
    expect([
      referenced.product.price,
      referenced.product.price_currency,
      referenced.product.brand,
      referenced.product.images,
      referenced.product.image_count,
      referenced.count,
    ]).toEqual([
      ['49'],
      ['EUR'],
      ['Northpeak'],
      ['https://cdn.example/front.jpg', '/img/side.jpg'],
      2,
      2,
    ]);
  });

  it('counts a ProductGroup as a Product that offers what its variants offer', () => {
    const grouped = page(
      ld({
        '@type': 'ProductGroup',
        name: 'Trail Shoe',
        productGroupID: 'TS',
        hasVariant: [
          { '@type': 'Product', sku: 'TS-9', offers: { '@type': 'Offer', price: '89' } },
          { '@type': 'Product', sku: 'TS-10', offers: { '@type': 'Offer', price: '95' } },
        ],
      }),
    ).structured_data;
    const group = grouped.blocks.find((block) => block.parent_property === '');
    expect([
      group?.type,
      group?.missing,
      grouped.types,
      grouped.product.price,
      grouped.product.group_id,
    ]).toEqual(['Product', [], ['Offer', 'Product'], ['89', '95'], ['TS']]);
  });

  it('keeps member, per-unit and down-payment prices out of the selling and list price', () => {
    const priced = product({
      offers: [
        {
          '@type': 'Offer',
          price: '105',
          priceCurrency: 'EUR',
          validForMemberTier: { '@id': '#gold' },
        },
        {
          '@type': 'Offer',
          price: '120',
          priceCurrency: 'USD',
          priceSpecification: [
            {
              '@type': 'UnitPriceSpecification',
              price: '99',
              validForMemberTier: { '@id': '#gold' },
            },
            { '@type': 'UnitPriceSpecification', price: '12', referenceQuantity: { value: 1 } },
            { '@type': 'UnitPriceSpecification', price: '20', priceComponentType: 'Downpayment' },
            {
              '@type': 'UnitPriceSpecification',
              price: '150',
              priceType: 'https://schema.org/ListPrice',
            },
          ],
        },
      ],
    });
    expect([priced.price, priced.price_currency, priced.list_price]).toEqual([
      ['120'],
      ['USD'],
      ['150'],
    ]);
  });

  it('rescales a rating to five stars only when another best rating is stated', () => {
    const rated = (aggregateRating: Record<string, unknown>) => {
      const { rating, review_count } = product({ aggregateRating });
      return [rating, review_count];
    };
    expect([
      rated({ ratingValue: 9, bestRating: 10, ratingCount: 120 }),
      rated({ ratingValue: '4.7', bestRating: '5', reviewCount: '38', ratingCount: '50' }),
      rated({ ratingValue: '4.7' }),
      rated({ ratingValue: '4.7', reviewCount: 0 }),
    ]).toEqual([
      [['4.5'], ['120']],
      [['4.7'], ['38']],
      [['4.7'], []],
      [[], ['0']],
    ]);
  });

  it('reads color, material, gender, condition and product id', () => {
    const described = (fields: Record<string, unknown>) => {
      const { color, material, gender, condition, product_id } = product(fields);
      return [color, material, gender, condition, product_id];
    };
    expect([
      described({
        color: 'Slate',
        material: { '@type': 'Text', name: 'Mesh' },
        audience: { '@type': 'PeopleAudience', suggestedGender: 'female' },
        itemCondition: 'https://schema.org/UsedCondition',
        offers: { '@type': 'Offer', itemCondition: 'https://schema.org/NewCondition' },
        productID: 'isbn:9780000000002',
      }),
      described({ itemCondition: 'https://schema.org/UsedCondition' }),
    ]).toEqual([
      [
        ['Slate'],
        ['Mesh'],
        ['female'],
        ['https://schema.org/NewCondition'],
        ['isbn:9780000000002'],
      ],
      [[], [], [], ['https://schema.org/UsedCondition'], []],
    ]);
  });

  it('stores every product: meta tag beside Open Graph', () => {
    expect(
      page(
        '<meta property="product:price:amount" content="89.00"><meta name="Product:Brand" content="Northpeak"><meta property="og:type" content="product">',
      ).product_meta,
    ).toEqual({ 'product:price:amount': '89.00', 'product:brand': 'Northpeak' });
  });
});
