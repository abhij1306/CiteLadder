import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  observedPrice,
  prepareRecommendations,
  sellerMerchant,
  type PreparedRecommendation,
} from '../src/commerce/shelf-parsing.ts';
import {
  creditedHolders,
  matchRecommendation,
  namedBrand,
  ownProduct,
} from '../src/commerce/shelf-names.ts';
import { itemMatch } from '../src/commerce/shelf.ts';
import { cardSeller, observedRating, storeName } from '../src/commerce/card-facts.ts';
import { answerProductCards } from '../src/commerce/answer-cards.ts';

describe('shelf matching', () => {
  it('counts a short brand as naming the product', () => {
    const printer = {
      id: randomUUID(),
      canonical_url: 'https://hp.example/products/laserjet-pro-400',
      page_urls: [],
      name: 'LaserJet Pro 400',
      brand: 'HP',
      attributes: {},
    };
    expect(
      matchRecommendation('HP LaserJet Pro 400 for small offices', {
        products: [printer],
        approved_competitors: [],
      }).product?.name,
    ).toBe('LaserJet Pro 400');
  });
  it('attributes a competitor product over another product of the same brand', () => {
    const rival = (product_name: string) => ({
      id: randomUUID(),
      canonical_url: `https://hoka.example/${product_name.toLowerCase()}`,
      product_name,
      brand_name: 'Hoka',
    });
    const target = { products: [], approved_competitors: [rival('Clifton'), rival('Bondi')] };
    const holder = (text: string) =>
      matchRecommendation(text, target).competitor?.product_name ?? 'none';
    expect(holder('The Hoka Bondi 8 cushions long runs')).toBe('Bondi');
    expect(holder('Hoka makes cushioned shoes')).toBe('none');
    expect(namedBrand('Hoka makes cushioned shoes', target)).toBe('Hoka');
  });
  it('records a brand-only mention as the brand, not a product of that brand', () => {
    const ridge = (name: string, slug: string) => ({
      id: randomUUID(),
      canonical_url: `https://ridge.com/products/${slug}`,
      page_urls: [],
      name,
      brand: 'Ridge',
      attributes: { availability: ['http://schema.org/InStock'] },
    });
    const trackerFrozenAsBrand = ridge('Ridge', 'tracker-card-3-pack');
    const target = {
      products: [trackerFrozenAsBrand, ridge('Ridge Tracker Card', 'tracker-card')],
      approved_competitors: [],
    };
    const span = 'Mostly cards: Ridge or Ekster';
    expect(matchRecommendation(span, target).product).toBeNull();
    expect(namedBrand(span, target)).toBe('Ridge');
    expect(
      matchRecommendation('The Ridge Tracker Card fits any wallet', target).product?.name,
    ).toBe('Ridge Tracker Card');
    expect(namedBrand('Mostly cards: Bellroy or Ekster', target)).toBe('');
  });
  const item = (
    name: string,
    brand: string,
    slug = name.toLowerCase().replaceAll(/\W+/gu, '-'),
  ) => ({
    id: randomUUID(),
    canonical_url: `https://${brand.toLowerCase()}.example/products/${slug}`,
    page_urls: [],
    name,
    brand,
    attributes: { series: 'Wallet' },
  });
  const catalog = (...products: ReturnType<typeof item>[]) => ({
    products,
    approved_competitors: [],
  });
  const ridgeRule = {
    ridge: {
      mode: 'context_required' as const,
      context_terms: [],
      exclusion_phrases: [],
      common_word: true,
    },
  };
  const ridge = catalog(
    item('Ridge Tracker Card', 'Ridge', 'tracker-card-3-pack'),
    item('Ridge Wallet', 'Ridge', 'test-card'),
    item('Ridge Wallet for MagSafe + Power Bank', 'Ridge'),
  );
  const names = (text: string, target: ReturnType<typeof catalog>) => {
    const match = matchRecommendation(text, target, ridgeRule);
    return match.product ? [match.product, ...match.twins].map((row) => row.name).sort() : [];
  };
  it.each([
    ['For the classic metal wallet, choose Ridge.', [], 'Ridge'],
    ['Ridge (ridge.com) is best known for its minimalist wallets.', [], 'Ridge'],
    ['For the classic metal wallet, choose Ridge. Wallet sizes vary by finish.', [], 'Ridge'],
    [
      '**1. Ridge Wallet** — $95: Manufacturer list price; finishes vary',
      ['Ridge Wallet'],
      'Ridge',
    ],
    ['The Ridge Wallet is about $72 on sale', ['Ridge Wallet'], 'Ridge'],
    [
      'Pair the Ridge Wallet for MagSafe + Power Bank with a phone',
      ['Ridge Wallet for MagSafe + Power Bank'],
      'Ridge',
    ],
    ['a ridge wallet of leather on a ridge on the trail', [], ''],
  ])('names a Ridge product only where the answer names it: %j', (text, products, brand) => {
    expect(names(text, ridge)).toEqual(products);
    expect(namedBrand(text, ridge, ridgeRule)).toBe(brand);
  });
  it('keeps a brand-only sentence the resolver omitted off every product', async () => {
    const [omitted] = (
      await prepareRecommendations('1. For the classic metal wallet, choose Ridge.', {
        resolver: { model: 'fixture', resolve: async () => ({ recommendations: [] }) },
      })
    ).recommendations;
    expect(omitted!.outcome).toBe('omitted');
    expect(itemMatch(omitted!, ridge, ridgeRule).product).toBeNull();
    const resolved: PreparedRecommendation = {
      ...omitted!,
      outcome: 'resolved',
      resolved: {
        span: 0,
        kind: 'product',
        title: 'Wallet',
        brand: 'Ridge',
        product_url: '',
        merchant_url: '',
      },
    };
    expect(itemMatch(resolved, ridge, ridgeRule).product?.name).toBe('Ridge Wallet');
  });
  it('credits a model only where its own brand names it, the longest name first', () => {
    const saucony = catalog(
      item('Triumph 22', 'Saucony'),
      item('Ride', 'Saucony'),
      item('Ride 17', 'Saucony'),
    );
    expect(names('Brooks Triumph 22 is similar to Saucony Ride 17', saucony)).toEqual(['Ride 17']);
    expect(names('Brooks Triumph 22 is similar to the Saucony line', saucony)).toEqual([]);
    expect(names('Saucony Ride for easy days', saucony)).toEqual(['Ride']);
    expect(names("Saucony's Triumph 22 cushions more", saucony)).toEqual(['Triumph 22']);
  });
  it('matches the short way answers name a longer catalog name', () => {
    expect(
      names(
        'Saucony Ride 17 is a great trainer',
        catalog(item('Ride 17 Running Shoes', 'Saucony')),
      ),
    ).toEqual(['Ride 17 Running Shoes']);
    expect(
      names('Saucony Ride 17', catalog(item("Ride 17 Men's Running Shoes", 'Saucony'))),
    ).toEqual(["Ride 17 Men's Running Shoes"]);
    expect(
      names('Saucony Ride for easy days', catalog(item('Ride 17 Running Shoes', 'Saucony'))),
    ).toEqual([]);
  });
  it('credits both gendered twins when the answer names neither', () => {
    const twins = catalog(item("Ride 17 Men's", 'Saucony'), item("Ride 17 Women's", 'Saucony'));
    expect(names('Saucony Ride 17 is a great trainer', twins)).toEqual([
      "Ride 17 Men's",
      "Ride 17 Women's",
    ]);
    expect(names("Saucony Women's Ride 17 for wide feet", twins)).toEqual(["Ride 17 Women's"]);
    expect(names("Women's Saucony Ride 17 for wide feet", twins)).toEqual(["Ride 17 Women's"]);
    const hurricane = catalog(
      item("Men's Hurricane 26", 'Saucony'),
      item("Women's Hurricane 26", 'Saucony'),
    );
    expect(names('Saucony Hurricane 26 (~$170)', hurricane)).toEqual([
      "Men's Hurricane 26",
      "Women's Hurricane 26",
    ]);
    const link = matchRecommendation(`Saucony Ride 17 ${twins.products[1]!.canonical_url}`, twins);
    expect([link.product?.name, link.product ? link.twins.length : -1]).toEqual([
      "Ride 17 Women's",
      0,
    ]);
  });
  it('credits every product of one name, up to the most one answer credits', () => {
    const shelf = (count: number) =>
      catalog(...Array.from({ length: count }, () => item('Harbor Desk Lamp', 'Harbor')));
    const credited = (count: number) =>
      creditedHolders(matchRecommendation('Pick the Harbor Desk Lamp', shelf(count)));
    const products = (count: number) => new Set(credited(count).map((row) => row.product?.id)).size;
    expect(products(500)).toBe(500);
    expect(products(501)).toBe(500);
  });
  it('reads only the products an answer could name once the catalog is known', () => {
    const reads = new Set<number>();
    const products = Array.from({ length: 300 }, (_, at) => {
      const row = item(`Harbor Model${at} Lamp`, 'Harbor');
      return new Proxy(row, {
        get: (target, key) => {
          reads.add(at);
          return Reflect.get(target, key);
        },
      });
    });
    const target = catalog(...products);
    const named = (text: string) => matchRecommendation(text, target).product?.name;
    expect(named('Pick the Harbor Model7 Lamp')).toBe('Harbor Model7 Lamp');
    reads.clear();
    expect(named('Pick the Harbor Model12 Lamp or the Harbor Model3 Lamp')).toBe(
      'Harbor Model12 Lamp',
    );
    expect(ownProduct({ title: 'The Model9', brand: '' }, { brands: [], catalog: target })).toBe(
      true,
    );
    expect(named('No lamp of theirs is worth it')).toBeUndefined();
    expect([...reads].sort((a, b) => a - b)).toEqual([3, 12]);
  });
  it.each([
    ['Harbor lamps and Harbor Lamp Shade', ['Harbor Lamp Shade']],
    ['The Harbor Desk Lamps light a room', ['Harbor Desk Lamp', 'Harbor Desk Lamp Women']],
    ['See https://harbor.example/products/shade', ['Harbor Lamp Shade']],
    ['Order code HL-220 today', ['Harbor Desk Lamp']],
    ['ソニーワイヤレスイヤホンは軽い', []],
    ['ソニー ワイヤレスイヤホン', ['ワイヤレスイヤホン']],
  ])('finds the same products through the index: %s', (text, expected) => {
    const target = catalog(
      Object.assign(item('Harbor Desk Lamp', 'Harbor'), { sku: 'HL-220' }),
      item('Harbor Desk Lamp Women', 'Harbor'),
      item('Harbor Lamp Shade', 'Harbor', 'shade'),
      item('ワイヤレスイヤホン', 'ソニー', 'wf-1'),
    );
    const match = matchRecommendation(text, target);
    const found = match.product ? [match.product, ...match.twins].map((row) => row.name) : [];
    expect(found.sort()).toEqual(expected);
  });
  it('never takes the brand’s own products or lines for competitors', () => {
    const own = {
      brands: ['Saucony'],
      catalog: catalog(
        item("Men's Triumph 24", 'Saucony'),
        item('Ride 19', 'Saucony'),
        item('Guide 19', 'Saucony'),
      ),
    };
    const ridgeOwn = { brands: ['Ridge'], catalog: ridge };
    expect(
      [
        { title: 'Triumph', brand: 'Saucony' },
        { title: 'Ride', brand: '' },
        { title: 'Guide', brand: '' },
        { title: 'Ghost 16', brand: 'Brooks' },
        { title: 'Triumph', brand: 'Brooks' },
        { title: 'Pegasus', brand: '' },
      ].map((observed) => ownProduct(observed, own)),
    ).toEqual([true, true, true, false, false, false]);
    expect(
      [
        { title: 'Wallet', brand: 'Ridge' },
        { title: 'Titanium', brand: 'Ridge' },
        { title: 'The Ridge', brand: '' },
        { title: 'Wallet', brand: '' },
        { title: 'Slim Sleeve', brand: 'Bellroy' },
      ].map((observed) => ownProduct(observed, ridgeOwn)),
    ).toEqual([true, true, true, true, false]);
  });
  it.each([
    ['Ride 17 $20 off', 'Ride 17'],
    ['Ride 17: save $20 today', 'Ride 17'],
    ['Ride 17 $9.99 shipping', 'Ride 17'],
    ['Ride 17 $140/mo for 12 months', 'Ride 17'],
    [
      'Ridge Wallet: watch “I Spent $3000 to Find the Best Minimalist Wallet in 2026 (Ridge',
      'Ridge Wallet',
    ],
    [
      'Ridge Wallet: see "I Spent $3000 to Find the Best Minimalist Wallet in 2026"',
      'Ridge Wallet',
    ],
    [
      'Ridge Wallet pairs with alternatives such as the MFi Rechargeable Wallet Tracker Card at $13.28',
      'Ridge Wallet',
    ],
    [
      'At $13.28 the MFi Rechargeable Wallet Tracker Card beats the Ridge Tracker Card',
      'Ridge Tracker Card',
    ],
  ])('reads no price of the product from %j', (span, name) => {
    expect(observedPrice(span, 'en-US', name).price).toBeNull();
  });
  it('finds the product by the leading words of its catalog name, and reads no price where it is absent', () => {
    expect(
      observedPrice(
        'Brooks Ghost 16 at $130. Saucony Ride 17 is softer',
        'en-US',
        'Ride 17 Running Shoes',
      ).price,
    ).toBeNull();
    expect(observedPrice('Saucony Hurricane 26 (~$170)', 'en-US', "Men's Hurricane 26")).toEqual({
      price: 170,
      currency: 'USD',
    });
    expect(observedPrice('Brooks Ghost 16 at $130', 'en-US', 'Ride 17').price).toBeNull();
    expect(
      observedPrice('1. [Pegasus 40](https://x.example/p) — $130', 'en-US', 'Pegasus 40'),
    ).toEqual({ price: 130, currency: 'USD' });
  });
  it('reads the price stated for the product itself', () => {
    expect(
      observedPrice('Saucony Guide 19 is a stable trainer at about $150', 'en-US', 'Guide 19'),
    ).toEqual({ price: 150, currency: 'USD' });
    expect(
      observedPrice('**1. Ridge Wallet** — $95: Manufacturer list price', 'en-US', 'Ridge Wallet'),
    ).toEqual({ price: 95, currency: 'USD' });
  });
  it('keeps a closing line after a list off its last item', async () => {
    const { recommendations } = await prepareRecommendations(
      '1. **Ridge Wallet** — $95\n   aluminium, holds 12 cards\n2. **Bellroy Slim Sleeve** — $79\n\nI Spent $3000 to Find the Best Minimalist Wallet in 2026 (Ridge',
    );
    expect(recommendations.map(({ span }) => span.text)).toEqual([
      '**Ridge Wallet** — $95 aluminium, holds 12 cards',
      '**Bellroy Slim Sleeve** — $79',
    ]);
  });
  it('takes a merchant only from a seller link the answer carries', () => {
    const answer = [
      '**Ekster**: [Ekster vs Ridge](https://www.youtube.com/watch?v=bievhI9Rwuw)',
      '[Buy](https://www.ekster.com/products/parliament) · [Review](https://www.cnet.com/x)',
      '[Guide](https://shop.example/blog/wallets) · [Cited](https://cited.example/p/1)',
      '[Best wallets](https://gear43.com/best-minimalist-wallets/) · [Amazon](https://www.amazon.com/Ridge-Wallet/dp/B07)',
      '[Picks](https://www.travelandleisure.com/style/best-travel-wallets) · [Ridge](https://ridge.com/)',
    ].join('\n');
    const seller = (url: string) =>
      sellerMerchant(url, {
        answer,
        citations: ['https://cited.example/p/1?utm_source=x'],
        sellerHosts: ['ridge.com'],
      }).domain;
    expect(seller('https://gear43.com/best-minimalist-wallets/')).toBe('');
    expect(seller('https://www.travelandleisure.com/style/best-travel-wallets')).toBe('');
    expect(seller('https://www.amazon.com/Ridge-Wallet/dp/B07')).toBe('www.amazon.com');
    expect(seller('https://ridge.com/')).toBe('ridge.com');
    expect(seller('https://www.ekster.com/products/parliament')).toBe('www.ekster.com');
    expect(seller('https://www.youtube.com/watch?v=bievhI9Rwuw')).toBe('');
    expect(seller('https://www.cnet.com/x')).toBe('');
    expect(seller('https://shop.example/blog/wallets')).toBe('');
    expect(seller('https://cited.example/p/1')).toBe('');
    expect(seller('https://absent.example/products/1')).toBe('');
    expect(seller('')).toBe('');
  });
  it('reads the store and rating a product card line names after its price', () => {
    const lines = [
      '**Ridge Founder Spec Aluminum Wallet** — $95.00 · Ridge · 4.8/5 (53280 reviews)',
      'Bellroy Slim Sleeve Wallet / $79.00 / Vixen & Beard + others · Rating 4.8/5 (537 reviews)',
      '**Ridge Aluminum Wallet** — $76.00: Ridge · 4.8/5',
      '**Bellroy Hide & Seek** — $95.00: Bellroy + others · 4.7/5 (1,331 reviews)',
      '**Bellroy Apex Slim Sleeve** · 4.5/5 · 58 reviews — $135 · Bellroy · Raven',
      '**Montblanc Sartorial Leather Bifold** — $490.00: Nordstrom · 5/5 (2 reviews)',
      '**Slim Sleeve:** It has a 4.5 rating from over 3,000 Amazon reviews.',
      '**Aluminum GRID Wallet**: priced around $65 from [The Oaks Apparel Co.](https://oaksapparel.com/products/grid). Reviews (4.1/5 stars) praise it.',
      '**Nova** — $80: A slim wallet that holds twelve cards and a cash strap.',
      '**Hide & Seek** rated 4.7 out of 5 by over 1,000 reviews',
      '**Nova Solo** — $95: list price · 4.6/5 (at least 3,000 reviews)',
      '**Nova Duo** — $95: list price · 4.6/5 (3,000,000,000 reviews)',
    ];
    expect(lines.map((line) => [cardSeller(line), observedRating(line)])).toEqual([
      ['Ridge', { rating: 4.8, reviews: 53280 }],
      ['Vixen & Beard', { rating: 4.8, reviews: 537 }],
      ['Ridge', { rating: 4.8, reviews: null }],
      ['Bellroy', { rating: 4.7, reviews: 1331 }],
      ['Bellroy', { rating: 4.5, reviews: 58 }],
      ['Nordstrom', { rating: 5, reviews: 2 }],
      ['', { rating: null, reviews: null }],
      ['', { rating: 4.1, reviews: null }],
      ['', { rating: null, reviews: null }],
      ['', { rating: 4.7, reviews: null }],
      ['', { rating: 4.6, reviews: null }],
      ['', { rating: 4.6, reviews: null }],
    ]);
    expect(storeName('24S')).toBe('24S');
    expect(observedRating('**Ridge** 4.8/5 or **Ekster** 4.4/5')).toEqual({
      rating: null,
      reviews: null,
    });
  });
  it('reads Google AI Mode product cards with their store, price and rating', () => {
    const cards = answerProductCards([
      {
        price: { raw: '$85.00', value: 85, currency: 'USD' },
        store: 'Bellroy',
        title: 'Bellroy Slim Sleeve',
        rating: 4.79,
        position: 5,
        productLink: 'https://www.google.com/search?ibp=oshop&prds=pvt:a,productDocid:149',
        productDocid: '14957844027563309416',
      },
      { price: { value: 60, currency: 'USD' }, store: 'SlimFold Wallet', title: 'SlimFold MICRO' },
      { store: 'Quince', title: '', rating: 9 },
      'not a card',
    ]);
    expect(cards).toEqual([
      {
        position: 5,
        title: 'Bellroy Slim Sleeve',
        tag: null,
        price: 85,
        currency: 'USD',
        merchant_name: 'Bellroy',
        url: '',
        domain: '',
        external_product_id: '14957844027563309416',
        image_url: null,
        rating: 4.79,
        reviews: null,
      },
      {
        position: 2,
        title: 'SlimFold MICRO',
        tag: null,
        price: 60,
        currency: 'USD',
        merchant_name: 'SlimFold Wallet',
        url: '',
        domain: '',
        external_product_id: null,
        image_url: null,
        rating: null,
        reviews: null,
      },
    ]);
  });
});
