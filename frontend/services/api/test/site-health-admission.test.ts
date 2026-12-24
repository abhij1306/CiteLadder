import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import { policy } from '../src/config.ts';
import { parseSitemapAsync } from '../src/site-health/analysis/off-thread.ts';
import { routePageKind } from '../src/site-health/routes.ts';
import { admittedUrls } from '../src/site-health/sitemap-walk.ts';
import { classifyUrlAdmission, listedAdmission } from '../src/site-health/url-admission.ts';
import {
  parseSitemap,
  SitemapCollector,
  SitemapParseError,
  SitemapTooLargeError,
} from '../src/web-evidence/sitemaps.ts';

const reasons = policy.site_health.crawl.exclusions;
const scope = { domain: 'example.test' };

describe('URL admission', () => {
  it('admits the registrable domain and its subdomains only', () => {
    expect(classifyUrlAdmission('https://blog.example.test/post', scope).accepted).toBe(true);
    expect(classifyUrlAdmission('https://example.test.evil/post', scope).reason).toBe(
      reasons.out_of_scope,
    );
  });

  it('separates hard exclusions and documents from ordinary pages', () => {
    expect(classifyUrlAdmission('https://example.test/search?q=x').reason).toBe(reasons.hard_query);
    expect(classifyUrlAdmission('https://account.example.test/').reason).toBe(reasons.hard_host);
    expect(classifyUrlAdmission('https://example.test/assets/app.js').reason).toBe(
      reasons.hard_asset,
    );
    const pdf = classifyUrlAdmission('https://example.test/Prospectus.PDF');
    expect(pdf).toMatchObject({
      accepted: true,
      disposition: 'inventory_only',
      itemKind: 'document',
    });
    expect(classifyUrlAdmission('https://example.test/sitemap.xml').accepted).toBe(false);
    expect(
      classifyUrlAdmission('https://example.test/sitemap-1.xml.gz', { infrastructure: 'sitemap' })
        .accepted,
    ).toBe(true);
  });

  it('admits the tracking-stripped target of a tagged link under the same scope rules', () => {
    const base = 'https://www.example.test/blogs/news/simulators';
    const tagged = classifyUrlAdmission(
      '/products/simulator-series-12?srsltid=AfmBOo&utm_source=chatgpt.com&size=12',
      { ...scope, base },
    );
    expect([tagged.accepted, tagged.url]).toEqual([
      true,
      'https://www.example.test/products/simulator-series-12?size=12',
    ]);
    expect(tagged.hash).toBe(
      classifyUrlAdmission('https://www.example.test/products/simulator-series-12?size=12', scope)
        .hash,
    );
    expect(
      classifyUrlAdmission('https://other.test/products/x?utm_source=chatgpt.com', scope).reason,
    ).toBe(reasons.out_of_scope);
    expect(classifyUrlAdmission('https://example.test/search?q=x&utm_source=y').reason).toBe(
      reasons.hard_query,
    );
  });

  it('refuses hrefs that only look relative', () => {
    const base = 'https://example.test/blogs/post';
    expect(classifyUrlAdmission('twitter.com/brand', { ...scope, base }).reason).toBe(
      reasons.invalid,
    );
    expect(
      classifyUrlAdmission('allhttps://example.test/collections/all', { ...scope, base }).reason,
    ).toBe(reasons.invalid);
    expect(classifyUrlAdmission('index.html', { ...scope, base }).url).toBe(
      'https://example.test/blogs/index.html',
    );
  });

  it('orders by the most valuable kind a path names', () => {
    const priority = (url: string) => classifyUrlAdmission(url).priority;
    expect(classifyUrlAdmission('https://example.test/').valueKind).toBe('homepage');
    expect(priority('https://example.test/products/widget')).toBeGreaterThan(
      priority('https://example.test/blog/widget'),
    );
    const kind = (path: string) => classifyUrlAdmission(`https://example.test${path}`).valueKind;
    expect(kind('/en-au/')).toBe('homepage');
    expect(kind('/blog/product-review')).toBe('article');
    expect(kind('/about-us')).toBe('about_contact');
    expect(kind('/contact')).toBe('about_contact');
    expect(kind('/privacy-policy')).toBe('trust_policy');
    expect(kind('/help/getting-started')).toBe('docs');
    expect(kind('/support/returns')).toBe('docs');
    expect(kind('/store/Airport%20West')).toBe('local');
    expect(kind('/stores/capalaba')).toBe('local');
    expect(kind('/shop/dresses')).toBe('category');
    expect(kind('/products/widget')).toBe('product');
    expect(kind('/productivity-tips')).toBe('other');
  });

  it('never files a path word under a kind the classifier route gives the same segment', () => {
    const pairs = Object.entries(policy.site_health.crawl.page_kinds).flatMap(([kind, row]) =>
      row.path_words.map((word) => [
        word,
        kind,
        routePageKind(`https://example.test/${word}/item`),
      ]),
    );
    expect(pairs).toContainEqual(['store', 'local', 'local']);
    expect(pairs.filter(([, kind, routed]) => routed !== null && routed !== kind)).toEqual([]);
  });
});

it('keeps content about crawler paths while excluding platform redirectors', () => {
  const scope = { domain: 'example.com' };
  for (const path of [
    '/cdn-cgi/l/email-protection',
    '/customer_authentication/redirect',
    '/customer_identity/login',
    '/account_login',
  ]) {
    expect(classifyUrlAdmission(`https://example.com${path}`, scope)).toMatchObject({
      accepted: false,
      reason: 'hard_excluded_path',
    });
  }
  for (const path of ['/blog/cdn-cgi-explained', '/docs/how-cdn-cgi-works', '/cdn-cgifted']) {
    expect(classifyUrlAdmission(`https://example.com${path}`, scope).accepted).toBe(true);
  }
});

it('inventories readable documents while refusing binary downloads and oversized URLs', () => {
  for (const extension of ['pdf', 'docx', 'md']) {
    expect(classifyUrlAdmission(`https://example.com/download.${extension}`)).toMatchObject({
      accepted: true,
      disposition: 'inventory_only',
      itemKind: 'document',
    });
  }
  for (const extension of ['zip', 'exe', 'tar', 'deb', 'rpm', 'apk', 'dmg']) {
    expect(classifyUrlAdmission(`https://example.com/download.${extension}`)).toMatchObject({
      accepted: false,
      reason: 'hard_excluded_asset',
    });
  }
  expect(
    classifyUrlAdmission(`https://example.com/page?context=${'x'.repeat(2048)}`),
  ).toMatchObject({
    accepted: false,
    url: null,
    reason: 'invalid_url',
  });
});

it('keeps a public-suffix sibling outside the root site', () => {
  const scope = { domain: 'example.co.uk' };
  expect(classifyUrlAdmission('https://docs.example.co.uk/page', scope).accepted).toBe(true);
  for (const host of ['other.co.uk', 'example.co.uk.evil.com', 'notexample.co.uk']) {
    expect(classifyUrlAdmission(`https://${host}/page`, scope)).toMatchObject({
      accepted: false,
      reason: 'out_of_scope',
    });
  }
});

describe('sitemaps', () => {
  const limits = { maxDecodedBytes: 4096, maxUrls: 3, maxIndexDepth: 1, maxUrlChars: 2048 };
  const urlset = (...locs: string[]) =>
    Buffer.from(
      `<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locs
        .map((loc) => `<url><loc> ${loc} </loc></url>`)
        .join('')}</urlset>`,
    );
  const read = (body: Buffer) => parseSitemap(body, 'text/xml', limits);
  const collector = (options: Partial<ConstructorParameters<typeof SitemapCollector>[0]> = {}) =>
    new SitemapCollector({
      limits,
      maxSiteUrls: 100,
      maxRetainedBytes: 1_000_000,
      maxUrlSources: 20,
      seeds: [],
      maxReferences: 100,
      follows: () => true,
      ...options,
    });
  const listedUrls = (walk: SitemapCollector) => [...walk.pages.keys()];
  const datesOf = (walk: SitemapCollector) => [...walk.pages.values()].map((page) => page.lastmod);

  it('reads page URLs and index references, and decodes gzip under the cap', () => {
    expect(parseSitemap(urlset('https://example.test/a?x=1&amp;y=2'), 'text/xml', limits)).toEqual({
      urls: ['https://example.test/a?x=1&y=2'],
      lastmod: new Map(),
      refs: [],
      truncated: false,
    });
    const index = Buffer.from(
      '<sitemapindex><sitemap><loc>https://example.test/s1.xml</loc></sitemap></sitemapindex>',
    );
    expect(parseSitemap(gzipSync(index), 'application/gzip', limits)).toEqual({
      urls: [],
      lastmod: new Map(),
      refs: ['https://example.test/s1.xml'],
      truncated: false,
    });
  });

  it('flags a collected list a safety ceiling cut short, so its count is a lower bound', () => {
    const four = urlset('/1', '/2', '/3', '/4')
      .toString()
      .replaceAll('> /', '> https://example.test/');
    const capped = collector();
    capped.add('https://example.test/sitemap.xml', read(Buffer.from(four)), 0);
    expect([capped.pages.size, capped.truncated]).toEqual([3, true]);
    const whole = collector();
    whole.add('https://example.test/sitemap.xml', read(urlset('https://example.test/1')), 0);
    expect([whole.pages.size, whole.truncated]).toEqual([1, false]);
    const looped = collector();
    const index = (loc: string) =>
      Buffer.from(`<sitemapindex><sitemap><loc>${loc}</loc></sitemap></sitemapindex>`);
    looped.add('https://example.test/a.xml', read(index('https://example.test/b.xml')), 0);
    looped.add('https://example.test/b.xml', read(index('https://example.test/a.xml')), 1);
    expect(looped.truncated).toBe(false);
    looped.add('https://example.test/b.xml', read(index('https://example.test/c.xml')), 1);
    expect(looped.truncated).toBe(true);
  });

  it('drops an address no crawl could admit and stops keeping addresses at a total size', () => {
    const long = `https://example.test/${'x'.repeat(limits.maxUrlChars)}`;
    expect(read(urlset(long, 'https://example.test/a'))).toMatchObject({
      urls: ['https://example.test/a'],
      truncated: false,
    });
    const walk = collector({ maxRetainedBytes: 40 });
    walk.add('https://example.test/s.xml', read(urlset('https://example.test/a')), 0);
    expect([walk.full, walk.truncated]).toEqual([false, false]);
    walk.add(
      'https://example.test/t.xml',
      read(urlset('https://example.test/b', 'https://example.test/c')),
      0,
    );
    expect(listedUrls(walk)).toEqual(['https://example.test/a', 'https://example.test/b']);
    expect([walk.full, walk.truncated]).toEqual([true, true]);
  });

  it('keeps each page URL’s first declared lastmod through the collector', () => {
    const dated = Buffer.from(
      `<urlset><url><loc>https://example.test/a</loc><lastmod> 2026-09-01 </lastmod></url>
      <url><loc>https://example.test/b</loc></url>
      <url><loc>https://example.test/a</loc><lastmod>2020-01-01</lastmod></url></urlset>`,
    );
    const walk = collector();
    walk.add('https://example.test/sitemap.xml', read(dated), 0);
    expect(listedUrls(walk)).toEqual(['https://example.test/a', 'https://example.test/b']);
    expect(datesOf(walk)).toEqual(['2026-09-01', null]);
  });

  it('counts a repeated page URL once and keeps a bounded number of the sitemaps naming it', async () => {
    const walk = collector({ maxSiteUrls: 2, maxUrlSources: 2 });
    const page = 'https://example.test/a';
    for (const name of ['one', 'two', 'three'])
      walk.add(`https://example.test/${name}.xml`, read(urlset(page, page, page)), 1);
    expect([listedUrls(walk), walk.full, walk.truncated]).toEqual([[page], false, false]);
    expect(walk.pages.get(page)?.sources).toEqual([
      'https://example.test/one.xml',
      'https://example.test/two.xml',
    ]);
    expect((await admittedUrls(walk, { domain: 'example.test' })).discovered).toBe(1);
  });

  it('follows no more references than the walk has places for, and says the list was cut', () => {
    const judged: string[] = [];
    const walk = collector({
      limits: { ...limits, maxUrls: 100 },
      maxReferences: 5,
      follows: (ref) => {
        judged.push(ref);
        return ref.includes('/in');
      },
    });
    const index = (name: string, refs: string[]) =>
      walk.add(
        `https://example.test/${name}.xml`,
        { urls: [], lastmod: new Map(), refs, truncated: false },
        0,
      );
    const inside = ['1', '2', '3'].map((id) => `https://example.test/in${id}.xml`);
    expect(index('a', inside.slice(0, 2))).toEqual(inside.slice(0, 2));
    expect(walk.truncated).toBe(false);
    expect(index('b', [...inside, 'https://example.test/in4.xml'])).toHaveLength(4);
    expect(walk.truncated).toBe(false);
    judged.length = 0;
    const outside = Array.from({ length: 80 }, (_, id) => `https://example.test/out${id}.xml`);
    expect(index('c', outside)).toEqual([]);
    expect([judged.length, walk.truncated]).toEqual([10, true]);
    expect(index('d', [...inside, 'https://example.test/in5.xml'])).toHaveLength(4);
    expect(index('e', ['https://example.test/in6.xml'])).toEqual([]);
  });

  it('judges a bounded number of references over the whole walk, not per sitemap', () => {
    const judged: string[] = [];
    const walk = collector({
      maxReferences: 2,
      follows: (ref) => {
        judged.push(ref);
        return ref.endsWith('/in.xml');
      },
    });
    const refs = (name: string) =>
      Array.from({ length: 15 }, (_, id) => `https://other.test/${name}${id}.xml`);
    const add = (name: string, named: string[]) =>
      walk.add(
        `https://example.test/${name}.xml`,
        { urls: [], lastmod: new Map(), refs: named, truncated: false },
        0,
      );
    expect(add('a', ['https://example.test/in.xml', ...refs('a')])).toHaveLength(1);
    for (const name of ['b', 'c', 'd']) add(name, refs(name));
    expect(judged).toHaveLength(20);
  });

  it('keeps one list of sitemaps for all the pages one sitemap lists, and charges an address for its stored form', () => {
    const walk = collector({ limits: { ...limits, maxUrls: 100 } });
    const pages = Array.from({ length: 50 }, (_, id) => `https://example.test/${id}`);
    walk.add('https://example.test/one.xml', read(urlset(...pages.slice(0, 3))), 1);
    walk.add('https://example.test/two.xml', read(urlset(...pages.slice(1, 3))), 1);
    const sources = [...walk.pages.values()].map((page) => page.sources);
    expect(sources.map((list) => list.length)).toEqual([1, 2, 2]);
    expect(sources[1]).toBe(sources[2]);
    const kept = (loc: string) => {
      const small = collector({ maxRetainedBytes: 130 });
      small.add('https://example.test/s.xml', read(urlset(`${loc}1`, `${loc}2`, `${loc}3`)), 0);
      return small.pages.size;
    };
    expect([kept(`https://example.test/${'e'.repeat(20)}`), kept('https://example.test/')]).toEqual(
      [3, 3],
    );
    expect(kept(`https://example.test/${'\u00e9'.repeat(20)}`)).toBe(1);
  });

  it('takes the date of a page from a later sitemap when the first one gave none', () => {
    const url = 'https://example.test/a';
    const walk = collector({ maxSiteUrls: 1 });
    const add = (name: string, urls: string[], dates: [string, string][]) =>
      walk.add(name, { urls, lastmod: new Map(dates), refs: [], truncated: false }, 1);
    add('https://example.test/one.xml', [url], []);
    const past = 'https://example.test/past-the-limit';
    add(
      'https://example.test/two.xml',
      [url, past],
      [
        [url, '2026-01-02'],
        [past, '2026-01-02'],
      ],
    );
    add('https://example.test/three.xml', [url], [[url, '2026-03-04']]);
    expect(datesOf(walk)).toEqual(['2026-01-02']);
  });

  it('counts a starting sitemap that another one names only once', () => {
    const url = (name: string) => `https://example.test/${name}.xml`;
    const walk = collector({ seeds: [url('index'), url('news')], maxReferences: 3 });
    const document = { urls: [], lastmod: new Map(), truncated: false };
    const refs = [url('news'), url('pages')];
    expect(walk.add(url('index'), { ...document, refs }, 0)).toEqual(refs);
    expect(walk.truncated).toBe(false);
    expect(walk.add(url('news'), { ...document, refs: [url('more')] }, 0)).toEqual([]);
    expect(walk.truncated).toBe(true);
  });

  it('refuses entity declarations, malformed XML and decompression bombs', () => {
    const entity = Buffer.from(
      '<!DOCTYPE x [<!ENTITY a "aaaa">]><urlset><url><loc>&a;</loc></url></urlset>',
    );
    expect(() => parseSitemap(entity, 'text/xml', limits)).toThrow(SitemapParseError);
    expect(() => parseSitemap(Buffer.from('<urlset><url>'), 'text/xml', limits)).toThrow(
      SitemapParseError,
    );
    const thrown = (body: Buffer) => {
      try {
        parseSitemap(body, 'application/gzip', limits);
      } catch (error) {
        return error instanceof Error ? error.constructor : null;
      }
      return null;
    };
    expect(thrown(gzipSync(Buffer.alloc(limits.maxDecodedBytes * 4, 'a')))).toBe(
      SitemapTooLargeError,
    );
    expect(thrown(Buffer.from([0x1f, 0x8b, 1, 2, 3]))).toBe(SitemapParseError);
  });

  it('caps collected URLs site-wide and stops following references at the depth bound, a loop or another domain', () => {
    const walk = collector({
      maxSiteUrls: 3,
      follows: (ref) => ref.startsWith('https://example.test/'),
    });
    const index = Buffer.from(
      '<sitemapindex><sitemap><loc>https://example.test/root.xml</loc></sitemap>' +
        '<sitemap><loc>https://example.test/child.xml</loc></sitemap></sitemapindex>',
    );
    expect(walk.add('https://example.test/root.xml', read(index), 0)).toEqual([
      'https://example.test/child.xml',
    ]);
    expect(walk.add('https://example.test/child.xml', read(index), 1)).toEqual([]);
    walk.add('https://example.test/u1.xml', read(urlset('a', 'b')), 1);
    expect(walk.truncated).toBe(false);
    walk.add('https://example.test/u2.xml', read(urlset('c', 'd')), 1);
    expect([listedUrls(walk), walk.truncated]).toEqual([['a', 'b', 'c'], true]);
    const again = Buffer.from(
      '<sitemapindex><sitemap><loc>https://EXAMPLE.test/root.xml#top</loc></sitemap></sitemapindex>',
    );
    expect(walk.add('https://example.test/other.xml', read(again), 0)).toEqual([]);
    const offsite = collector({ follows: (ref) => ref.startsWith('https://example.test/') });
    const mixed = Buffer.from(
      '<sitemapindex><sitemap><loc>https://example.test/s1.xml</loc></sitemap>' +
        '<sitemap><loc>https://other.test/s2.xml</loc></sitemap></sitemapindex>',
    );
    expect(offsite.add('https://example.test/index.xml', read(mixed), 0)).toEqual([
      'https://example.test/s1.xml',
    ]);
    expect(offsite.truncated).toBe(true);
  });

  it('takes a listed page’s kind from the child sitemap named for it, else from its path', async () => {
    const site = 'https://example.test';
    const walk = new SitemapCollector({
      limits: { maxDecodedBytes: 4096, maxUrls: 10, maxIndexDepth: 1, maxUrlChars: 2048 },
      maxSiteUrls: 100,
      maxRetainedBytes: 1_000_000,
      maxUrlSources: 20,
      seeds: [],
      maxReferences: 100,
      follows: () => true,
    });
    const child = (name: string, ...paths: string[]) =>
      walk.add(
        `${site}/medias/${name}`,
        parseSitemap(urlset(...paths.map((path) => `${site}${path}`)), 'text/xml', limits),
        1,
      );
    child(
      'product-sitemap.xml',
      '/Categories/Mens/Flannelette-Shirt/MN154_1648598_GREY',
      '/Categories/Kids/Pyjamas/KP1_22_RED',
    );
    child('category-sitemap.xml', '/kids-boxer-shorts-orange', '/wiggles-kids-clothing');
    child('brand-sitemap.xml', '/wiggles-kids-clothing', '/cars-baby-bodysuits-onesies');
    child('store-sitemap.xml', '/store/capalaba');
    child('sitemap_products_1.xml', '/Categories/Kids/Pyjamas/KP1_22_RED');
    child('product_updates-sitemap.xml', '/kids-tshirts');
    child('sitemap-3.xml', '/about-us', '/toy-story-shoes', '/shop/dresses');
    const kinds = Object.fromEntries(
      (await admittedUrls(walk, { domain: 'example.test' })).listed.map(({ item }) => [
        new URL(item.url).pathname,
        item.valueKind,
      ]),
    );
    expect(kinds).toEqual({
      '/Categories/Mens/Flannelette-Shirt/MN154_1648598_GREY': 'product',
      '/Categories/Kids/Pyjamas/KP1_22_RED': 'product',
      '/kids-boxer-shorts-orange': 'category',
      '/wiggles-kids-clothing': 'category',
      '/cars-baby-bodysuits-onesies': 'category',
      '/store/capalaba': 'local',
      '/kids-tshirts': 'other',
      '/about-us': 'about_contact',
      '/toy-story-shoes': 'other',
      '/shop/dresses': 'category',
    });
  });

  it('takes the highest tier among the named children that list a page, whatever the fetch order', async () => {
    const kindOf = async (lists: [string, ...string[]][], maxSiteUrls = 100) => {
      const walk = new SitemapCollector({
        limits: { maxDecodedBytes: 4096, maxUrls: 10, maxIndexDepth: 1, maxUrlChars: 2048 },
        maxSiteUrls,
        maxRetainedBytes: 1_000_000,
        maxUrlSources: 20,
        seeds: [],
        maxReferences: 100,
        follows: () => true,
      });
      for (const [name, ...paths] of lists)
        walk.add(
          `https://example.test/${name}`,
          read(urlset(...paths.map((path) => `https://example.test${path}`))),
          1,
        );
      return (await admittedUrls(walk, { domain: 'example.test' })).listed.map(({ item }) => [
        new URL(item.url).pathname,
        item.valueKind,
      ]);
    };
    const named: [string, ...string[]][] = [
      ['category-sitemap.xml', '/a'],
      ['store-sitemap.xml', '/a?utm_source=feed'],
      ['page-sitemap.xml', '/a'],
    ];
    expect(await kindOf(named)).toEqual([['/a', 'local']]);
    expect(await kindOf(named.toReversed())).toEqual([['/a', 'local']]);
    const atCeiling = await kindOf(
      [
        ['category-sitemap.xml', '/a', '/b'],
        ['product-sitemap.xml', '/a', '/c'],
      ],
      2,
    );
    expect(atCeiling).toEqual([
      ['/a', 'product'],
      ['/b', 'category'],
    ]);
  });

  it.each<[string, string | null]>([
    ['/sitemap_products_1.xml', 'product'],
    ['/es-US/sitemap_products_1.xml', 'product'],
    ['/sitemap_collections_1.xml', 'category'],
    ['/sitemap_blogs_1.xml', 'article'],
    ['/sitemap_articles_1.xml', 'article'],
    ['/post-sitemap.xml', 'article'],
    ['/post-sitemap2.xml', 'article'],
    ['/product-sitemap2.xml', 'product'],
    ['/documentation-sitemap3.xml', 'docs'],
    ['/category-sitemap.xml', 'category'],
    ['/sitemap-product-4.xml', 'product'],
    ['/sitemap-core-category.xml', 'category'],
    ['/sitemap-core-brand-category-2.xml', 'category'],
    ['/sitemap/au/product-sitemap-a.xml', 'product'],
    ['/collection-sitemap.xml', 'category'],
    ['/storelocation-sitemap.xml', 'local'],
    ['/medias/colour-sitemap.xml', 'category'],
    ['/blog/sitemap.xml', 'article'],
    ['/help/sitemap.xml', 'docs'],
    ['/es-es/blog/sitemap.xml', 'article'],
    ...[
      '/sitemap_pages_1.xml',
      '/sitemap_metaobject_pages_1.xml',
      '/hreflang_sitemap.xml',
      '/page-sitemap.xml',
      '/author-sitemap.xml',
      '/product_updates-sitemap.xml',
      '/feature_request-sitemap.xml',
      '/yoast_employees-sitemap.xml',
      '/sitemap-campaign-landing-page.xml',
      '/content-sitemap.xml',
      '/seller-sitemap.xml',
      '/customers/sitemap.xml',
      '/blog/product-sitemap.xml',
      '/sitemap/partition-3.xml',
      '/generated_sitemap_part1.xml',
      '/sitemaps/sitemap_12.xml',
      '/profiles_sitemap0.xml',
    ].map((path): [string, null] => [path, null]),
  ])('reads the child sitemap %s as %s for a page its path does not name', (path, kind) => {
    const page = classifyUrlAdmission('https://example.test/kids-boxer-shorts-orange');
    const listed = listedAdmission(page, [`https://example.test${path}`]);
    expect([listed.admission.valueKind, listed.declaredKind]).toEqual([kind ?? 'other', kind]);
  });

  it('parses a sitemap off the event loop with the same answer and refusals', async () => {
    const dated = Buffer.from(
      '<urlset><url><loc>https://example.test/a</loc><lastmod>2026-09-01</lastmod></url></urlset>',
    );
    expect(await parseSitemapAsync(gzipSync(dated), 'application/gzip', limits)).toEqual({
      urls: ['https://example.test/a'],
      lastmod: new Map([['https://example.test/a', '2026-09-01']]),
      refs: [],
      truncated: false,
    });
    await expect(
      parseSitemapAsync(Buffer.from('<urlset><url>'), 'text/xml', limits),
    ).rejects.toThrow(new SitemapParseError('malformed sitemap XML'));
  });
});
