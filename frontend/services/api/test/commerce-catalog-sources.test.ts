import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { parsePrice, priceSpan, type CatalogItem } from '../src/commerce/catalog-rows.ts';
import { policy } from '../src/config.ts';
import { catalogItems, keptCategories, treeProposal } from '../src/commerce/catalog-sources.ts';
import { catalogPayload, storeProducts } from './bigcommerce-fixtures.ts';

const fixture = (name: string) =>
  readFileSync(new URL(`./fixtures/catalog-sources/${name}`, import.meta.url), 'utf8');
const shopify = (store: string) =>
  JSON.stringify({ store, pages: [fixture('shopify-products.json')] });
const items = (list: CatalogItem[]) => list.filter((item) => item.kind === 'item');

afterEach(() => vi.restoreAllMocks());

describe('the work a catalog file can ask for', () => {
  it('stops reading a delimited file just past the row limit', () => {
    const limit = policy.commerce.import_max_rows;
    policy.commerce.import_max_rows = 2;
    try {
      const rows = ['A', 'B', 'C', 'D'].map((name) => `${name},Acme,${name}-1`);
      expect(() => catalogItems('csv', ['title,brand,sku', ...rows, 'E"x,'].join('\n'))).toThrow(
        expect.objectContaining({
          message: 'The file has more than 2 products',
          code: 'catalog_too_large',
        }),
      );
    } finally {
      policy.commerce.import_max_rows = limit;
    }
  });
  it('reads only the known columns of a wide file', () => {
    const extra = Array.from({ length: 200 }, (_, at) => `note_${at}`);
    const rows = Array.from({ length: 100 }, (_, at) => `Lamp ${at},Acme${',x'.repeat(200)}`);
    const trims = vi.spyOn(String.prototype, 'trim');
    const read = catalogItems('csv', [`title,brand,${extra.join(',')}`, ...rows].join('\n'));
    expect(trims.mock.calls.length).toBeLessThan(2000);
    expect(read).toHaveLength(100);
    expect(read[99]).toMatchObject({ kind: 'item', values: { name: 'Lamp 99', brand: 'Acme' } });
  });
  it('joins a long chain of categories without walking it again for every link', () => {
    const rows = Array.from({ length: 400 }, (_, at) => `Lamp ${at},Acme,c${at} > c${at + 1}`);
    const chained = catalogItems('csv', `title,brand,category\n${rows.join('\n')}\n`);
    const reads = vi.spyOn(Map.prototype, 'get');
    const tree = treeProposal(chained, new Set());
    expect(reads.mock.calls.length).toBeLessThan(10_000);
    expect(tree).toHaveLength(401);
    expect(tree.at(-1)).toMatchObject({ name: 'c400', depth: 400, parent_key: 'c399' });
  });
  it('never links a category under its own descendant', () => {
    const [looped] = catalogItems(
      'csv',
      'title,brand,category\nLamp,Acme,a > b|b > c|c > a|d > a\n',
    );
    expect(treeProposal([looped!], new Set()).map((row) => [row.key, row.parent_key])).toEqual([
      ['d', null],
      ['a', 'd'],
      ['b', 'a'],
      ['c', 'b'],
    ]);
  });
  it('spans the prices of a product with very many variants', () => {
    const prices = Array.from({ length: 200_000 }, (_, at) => 1 + (at % 500));
    expect(priceSpan(prices)).toEqual({ price: 1, price_max: 500 });
  });
});

describe('the CSV template', () => {
  it('maps the template columns, parses prices and category paths, and rejects rows with their reason', () => {
    expect(catalogItems('csv', fixture('template.csv'))).toEqual([
      {
        kind: 'item',
        row_number: 2,
        values: {
          name: 'Trail Runner',
          brand: 'Acme',
          description: 'Grippy, light trail shoe',
          price: 120,
          currency: 'USD',
          canonical_url: 'https://shop.example/products/trail-runner',
          image_url: 'https://cdn.example/trail.png',
          image_count: 1,
          sku: 'TR-1',
          gtin: '0012345678905',
        },
        variants: [],
        paths: [['Footwear', 'Running', 'Trail'], ['Sale']],
      },
      {
        kind: 'item',
        row_number: 3,
        values: {
          name: 'Road Runner',
          brand: 'Acme',
          price: 89.5,
          currency: 'USD',
          canonical_url: 'https://shop.example/products/road-runner',
          image_count: 0,
          sku: 'RR-1',
        },
        variants: [],
        paths: [['Footwear', 'Running']],
      },
      {
        kind: 'rejected',
        row_number: 4,
        detail: 'Price "$12" is not a number with an optional currency code',
      },
      { kind: 'rejected', row_number: 5, detail: 'title is required' },
    ]);
  });

  it('refuses a file without the required columns or any product', () => {
    expect(() => catalogItems('csv', 'title,price\nShoe,10\n')).toThrow(
      'The CSV template needs these columns: brand',
    );
    expect(() => catalogItems('csv', 'title,brand\n')).toThrow(
      expect.objectContaining({
        message: 'No products were found to import',
        code: 'catalog_empty',
      }),
    );
    expect(() => catalogItems('csv', '  ')).toThrow('The file is empty');
  });
});

describe('a BigCommerce catalog', () => {
  it('maps products with their brand, category paths, variant price range, identifiers and lead image', () => {
    const [trail, road] = items(catalogItems('bigcommerce', catalogPayload()));
    expect(trail).toEqual({
      kind: 'item',
      row_number: 1,
      values: {
        name: 'Trail Runner',
        brand: 'Acme',
        description: 'Grippy, light trail shoe',
        price: 120,
        price_max: 125,
        currency: 'USD',
        canonical_url: 'https://shop.acme.example/trail-runner/',
        image_url: 'https://cdn.example/trail.jpg',
        image_count: 2,
        sku: 'TR-1',
        gtin: '0012345678905',
        mpn: 'MPN-TR',
      },
      variants: [
        { title: '9', sku: 'TR-1-9', gtin: '111', price: 120, url: '' },
        { title: '10', sku: 'TR-1-10', gtin: '222', price: 125, url: '' },
      ],
      paths: [['Footwear', 'Running'], ['Sale']],
    });
    expect(road).toMatchObject({
      values: {
        price: 89.5,
        gtin: '0099999999999',
        canonical_url: 'https://shop.acme.example/road-runner/',
        image_count: 0,
      },
      variants: [],
      paths: [['Footwear', 'Running']],
    });
    expect(road).not.toHaveProperty('values.image_url');
  });

  it('takes a single variant’s price and identifiers when the product lacks them', () => {
    const [only] = items(
      catalogItems(
        'bigcommerce',
        catalogPayload([
          {
            ...storeProducts()[1]!,
            sku: '',
            gtin: '',
            variants: [
              { sku: 'RR-9', gtin: '777', price: 95, calculated_price: 92, option_values: [] },
            ],
          },
        ]),
      ),
    );
    expect(only).toMatchObject({ values: { price: 92, sku: 'RR-9', gtin: '777' }, variants: [] });
  });

  it('rejects a malformed product row and refuses an unreadable payload', () => {
    const list = catalogItems('bigcommerce', catalogPayload([{ id: 3 }, ...storeProducts()]));
    expect(list[0]).toEqual({
      kind: 'rejected',
      row_number: 1,
      detail: 'Not a BigCommerce product',
    });
    expect(items(list)).toHaveLength(2);
    expect(() => catalogItems('bigcommerce', '{"products": 1}')).toThrow(
      'The store returned an unreadable catalog',
    );
  });
});

describe('a Merchant Center feed', () => {
  it('groups an XML item group into one product with its variants and price range', () => {
    const [trail, sock] = items(catalogItems('merchant_center', fixture('merchant-center.xml')));
    expect(trail).toMatchObject({
      row_number: 1,
      values: {
        name: 'Trail Runner - Size 9',
        brand: 'Acme',
        price: 119,
        price_max: 129,
        currency: 'EUR',
        sku: 'TR-1',
        image_url: 'https://cdn.example/trail.png',
        image_count: 3,
      },
      paths: [['Footwear', 'Running', 'Trail']],
    });
    expect(trail?.kind === 'item' && trail.variants.map((v) => [v.sku, v.gtin, v.price])).toEqual([
      ['TR-1-9', '0012345678905', 119],
      ['TR-1-10', '0012345678912', 129],
    ]);
    expect(sock).toEqual({
      kind: 'item',
      row_number: 3,
      values: {
        name: 'Wool Sock',
        brand: 'Acme',
        price: 12,
        currency: 'EUR',
        canonical_url: 'https://shop.example/products/sock',
        sku: 'SK-1',
        mpn: 'SOCK-W',
      },
      variants: [],
      paths: [['Accessories']],
    });
  });

  it('reads an Atom feed’s g:link beside the entry’s own link element', () => {
    const atom = [
      '<?xml version="1.0"?>',
      '<feed xmlns="http://www.w3.org/2005/Atom" xmlns:g="http://base.google.com/ns/1.0">',
      '<entry><title>Wool Sock</title><link href="https://shop.example/feed"/>',
      '<g:id>SK-1</g:id><g:link>https://shop.example/products/sock</g:link>',
      '<g:price>12.00 EUR</g:price></entry>',
      '</feed>',
    ].join('');
    expect(catalogItems('merchant_center', atom)).toEqual([
      {
        kind: 'item',
        row_number: 1,
        values: {
          name: 'Wool Sock',
          price: 12,
          currency: 'EUR',
          canonical_url: 'https://shop.example/products/sock',
          sku: 'SK-1',
        },
        variants: [],
        paths: [],
      },
    ]);
  });

  it('reads Content API JSON and refuses an ambiguous price', () => {
    expect(catalogItems('merchant_center', fixture('merchant-center.json'))).toEqual([
      {
        kind: 'item',
        row_number: 1,
        values: {
          name: 'Wool Sock',
          brand: 'Acme',
          price: 12,
          currency: 'EUR',
          canonical_url: 'https://shop.example/products/sock',
          image_url: 'https://cdn.example/sock.png',
          image_count: 1,
          sku: 'SK-1',
        },
        variants: [],
        paths: [['Accessories', 'Socks']],
      },
      {
        kind: 'rejected',
        row_number: 2,
        detail: 'Price "1,299.00 EUR" is not a number with an optional currency code',
      },
    ]);
  });

  it('counts the distinct image and additional image links a JSON or text feed lists', () => {
    const json = JSON.stringify([
      {
        offerId: 'SK-1',
        title: 'Wool Sock',
        link: 'https://shop.example/products/sock',
        imageLink: 'https://cdn.example/sock.png',
        additionalImageLinks: ['https://cdn.example/sock-2.png', 'https://cdn.example/sock.png'],
      },
      { offerId: 'SK-2', title: 'Bare Sock', link: 'https://shop.example/products/bare' },
    ]);
    const tsv = [
      'id\ttitle\tlink\timage_link\tadditional_image_link',
      'SK-1\tWool Sock\thttps://shop.example/products/sock\thttps://cdn.example/a.png\thttps://cdn.example/b.png,https://cdn.example/c.png',
      'SK-2\tBare Sock\thttps://shop.example/products/bare\t\t',
    ].join('\n');
    const counts = (content: string) =>
      items(catalogItems('merchant_center', content)).map(
        (item) => item.kind === 'item' && item.values.image_count,
      );
    expect(counts(json)).toEqual([2, undefined]);
    expect(counts(tsv)).toEqual([3, 0]);
  });

  it('reads a product file in Google’s own layout, with spaced or underscored attribute names', () => {
    const products = items(catalogItems('merchant_center', fixture('merchant-center-google.tsv')));
    expect(products).toMatchObject([
      {
        row_number: 2,
        values: {
          name: 'Trail Runner 42',
          brand: 'Your brand',
          price: 120,
          currency: 'USD',
          sku: 'TR-001',
          image_url: 'https://www.example.com/images/trail-runner.jpg',
          image_count: 1,
        },
        variants: [
          { sku: 'TR-001-42', gtin: '00012345600012' },
          { sku: 'TR-001-43', gtin: '00012345600029' },
        ],
        paths: [['Footwear', 'Running']],
      },
      {
        row_number: 4,
        values: { name: 'Running Socks', sku: 'RS-002', gtin: '00012345600036', mpn: 'RS002' },
        variants: [],
        paths: [['Footwear', 'Accessories']],
      },
    ]);
  });

  it('reads a tab-separated feed and rejects a group priced in two currencies', () => {
    expect(catalogItems('merchant_center', fixture('merchant-center.tsv'))).toEqual([
      { kind: 'rejected', row_number: 2, detail: 'Variants are priced in different currencies' },
    ]);
  });
});

describe('a Shopify storefront', () => {
  it('turns variants into a price range and product type and tags into categories', () => {
    expect(catalogItems('shopify', shopify('acme.myshopify.com'))).toEqual([
      {
        kind: 'item',
        row_number: 1,
        values: {
          name: 'Trail Runner',
          brand: 'Acme',
          description: 'Grippy & light trail shoe',
          price: 119,
          price_max: 129,
          canonical_url: 'https://acme.myshopify.com/products/trail-runner',
          image_url: 'https://cdn.shopify.example/trail.png',
          image_count: 1,
        },
        variants: [
          { title: '9', sku: 'TR-1-9', gtin: '0012345678905', price: 119, url: '' },
          { title: '10', sku: 'TR-1-10', gtin: '0012345678912', price: 129, url: '' },
        ],
        paths: [['Running Shoes'], ['Trail'], ['Sale']],
      },
      {
        kind: 'item',
        row_number: 2,
        values: {
          name: 'Wool Sock',
          brand: 'Acme',
          price: 12,
          canonical_url: 'https://acme.myshopify.com/products/wool-sock',
          image_count: 0,
          sku: 'SK-1',
        },
        variants: [],
        paths: [],
      },
    ]);
  });
  it('reads a description as the visible text of its HTML', () => {
    const page = JSON.stringify({
      products: [
        {
          title: 'Café Mug',
          handle: 'cafe-mug',
          body_html:
            '<p title="a > b">Caf&eacute; &lt;mug&gt;&nbsp;&mdash; it&apos;s</p><script>track("x")</script><style>p{}</style><p>500&nbsp;ml',
          variants: [],
        },
      ],
    });
    const [item] = catalogItems('shopify', JSON.stringify({ store: 'acme.com', pages: [page] }));
    expect(item).toMatchObject({ values: { description: "Café <mug> — it's 500 ml" } });
    expect(item?.kind === 'item' && 'image_count' in item.values).toBe(false);
  });
});

describe('prices and the category tree', () => {
  it('reads a currency code on either side and never guesses', () => {
    expect(parsePrice('59.00 EUR')).toEqual({ amount: 59, currency: 'EUR' });
    expect(parsePrice('eur 59')).toEqual({ amount: 59, currency: 'EUR' });
    expect(parsePrice('59.5')).toEqual({ amount: 59.5, currency: '' });
    expect(() => parsePrice('USD 59 EUR')).toThrow('Price names two currencies');
    expect(() => parsePrice('59,00')).toThrow('is not a number');
  });

  it('proposes one tree depth-first and keeps each path up to an excluded category', () => {
    const parsed = catalogItems('csv', fixture('template.csv'));
    expect(
      treeProposal(parsed, new Set(['footwear'])).map((node) => [
        node.name,
        node.parent_key,
        node.depth,
        node.product_count,
        node.existing,
      ]),
    ).toEqual([
      ['Footwear', null, 0, 2, true],
      ['Running', 'footwear', 1, 2, false],
      ['Trail', 'running', 2, 1, false],
      ['Sale', null, 0, 1, false],
    ]);
    const [trail] = items(parsed);
    expect(trail?.kind === 'item' && keptCategories(trail.paths, new Set(['running']))).toEqual([
      'Footwear',
      'Sale',
    ]);
  });
});
