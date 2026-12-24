import { afterAll, describe, expect, it, vi } from 'vitest';

import { catalogItemsAsync, catalogOutlineAsync } from '../src/commerce/catalog-read.ts';
import { bigCommerceHead } from '../src/commerce/bigcommerce-catalog.ts';
import { catalogParts } from '../src/commerce/catalog-sources.ts';
import { policy } from '../src/config.ts';
import { forEachYielding } from '../src/event-loop.ts';
import { fetchPage } from '../src/page-documents/fetch-task.ts';
import { fetchBigCommerceCatalog } from '../src/integrations/bigcommerce.ts';
import { extractPage } from '../src/projects/html-evidence.ts';
import { resolveSite } from '../src/projects/site-resolution.ts';
import { factSettings } from '../src/site-health/analysis/facts.ts';
import {
  crawlerPoliciesAsync,
  extractFactsAsync,
  interpretationLimit,
  interpretingFor,
  readPageDocumentAsync,
  shopifyProductCountAsync,
} from '../src/site-health/analysis/off-thread.ts';
import { ThreadShares } from '../src/site-health/analysis/thread-shares.ts';
import { extractSourcePage } from '../src/source-pages/extract.ts';
import { documentPrefix, textContent } from '../src/web-evidence/html.ts';
import { STORE_HASH, STORE_TOKEN, storeApi } from './bigcommerce-fixtures.ts';
import { recordedSite } from './site-health-fixtures.ts';
import { testDatabase } from './support.ts';

const db = testDatabase();
afterAll(() => db.destroy());

const nested = (depth: number) => `${'<div>'.repeat(depth)}Deep text`;
const DEEP = nested(policy.web_fetch.markup_max_depth + 1);

const html = (body: string) => async (url: string) => ({
  url,
  status: 200,
  contentType: 'text/html',
  body: Buffer.from(body),
});

describe('the time each workspace gets', () => {
  it('favors who used the least, and lets no one save up time while away', () => {
    const shares = new ThreadShares();
    const [a, b, c] = ['a', 'b', 'c'].map((owner) => ({ owner }));
    const pick = (...waiting: { owner: string }[]) => shares.next(waiting)?.owner;
    expect(pick()).toBeUndefined();
    expect(pick(b!, a!)).toBe('b');
    shares.charge('a', 9000, [a!, b!]);
    shares.charge('b', 4000, [a!, b!]);
    expect(pick(a!, b!)).toBe('b');
    shares.charge('b', 6000, [a!, b!]);
    expect(pick(b!, a!)).toBe('a');
    expect(pick(a!, b!, c!)).toBe('a');
    shares.charge('a', 500, [a!, b!, c!]);
    expect(pick(a!, b!, c!)).toBe('c');
    shares.charge('c', 600, [a!, b!, c!]);
    expect(pick(c!, a!, b!)).toBe('a');
  });
});

describe('markup past the document limits', () => {
  it('analyzes what comes before them and marks the page as truncated', async () => {
    const read = (body: string) =>
      extractFactsAsync(
        Buffer.from(body),
        { finalUrl: 'https://shop.test/', contentType: 'text/html' },
        factSettings({}),
      );
    const open = await read(`<title>Shop</title>${nested(500)}`);
    expect(open).toMatchObject({ title: 'Shop', extraction: { truncated: false } });
    const { title, extraction } = await read(`<title>Shop</title><h1>Sale</h1>${DEEP}`);
    expect([title, extraction]).toEqual([
      'Shop',
      { state: 'available', reason: '', truncated: true },
    ]);
    const comments = (count: number) =>
      documentPrefix(Buffer.from(`<title>Shop</title>${'<!---->'.repeat(count)}`));
    const over = comments(policy.web_fetch.markup_max_nodes);
    expect([over.complete, comments(10).complete]).toEqual([false, true]);
    expect(textContent(over.root)).toBe('Shop');
  });

  it('says whether a read ran out of time, memory or patience', async () => {
    const page = { finalUrl: 'https://shop.test/' };
    const large = Buffer.from('<p>Long notes.</p>'.repeat(4000));
    const limitOf = (read: Promise<unknown>) => read.then(() => null, interpretationLimit);
    vi.stubEnv('SITE_HEALTH_INTERACTIVE_INTERPRETATION_WAIT_SECONDS', '0.001');
    const running = extractFactsAsync(large, page, factSettings({}));
    const waiting = limitOf(readPageDocumentAsync(Buffer.from('<p>Hi</p>'), page));
    vi.unstubAllEnvs();
    expect(await waiting).toBe('busy');
    expect((await running).has_html).toBe(true);
    vi.stubEnv('SITE_HEALTH_INTERACTIVE_INTERPRETATION_TIMEOUT_SECONDS', '0.001');
    const slow = limitOf(readPageDocumentAsync(large, page));
    vi.unstubAllEnvs();
    expect(await slow).toBe('timeout');
    expect(
      interpretationLimit(Object.assign(new Error(), { code: 'ERR_WORKER_OUT_OF_MEMORY' })),
    ).toBe('out_of_memory');
    expect(await limitOf(readPageDocumentAsync(Buffer.from(DEEP), page))).toBe('too_complex');
  });

  it('reads a page someone is waiting for before queued crawl pages', async () => {
    const page = { finalUrl: 'https://shop.test/' };
    const body = Buffer.from('<p>Notes.</p>'.repeat(2000));
    const order: string[] = [];
    const crawl = (name: string) =>
      extractFactsAsync(body, page, factSettings({})).then(() => order.push(name));
    await Promise.all([
      crawl('running'),
      crawl('queued'),
      readPageDocumentAsync(body, page).then(() => order.push('interactive')),
    ]);
    expect(order).toEqual(['running', 'interactive', 'queued']);
  });

  it('shares the thread by the time each workspace used, in both lanes', async () => {
    const page = { finalUrl: 'https://shop.test/' };
    const large = Buffer.from('<p>Notes.</p>'.repeat(6000));
    const small = Buffer.from('<p>Notes.</p>');
    for (const read of [
      (body: Buffer) => extractFactsAsync(body, page, factSettings({})),
      (body: Buffer) => readPageDocumentAsync(body, page),
    ]) {
      const order: string[] = [];
      const ask = (workspace: string, body: Buffer) =>
        interpretingFor(workspace, () => read(body)).then(() => order.push(workspace));
      const slow = [large, large, large].map((body) => ask('slow', body));
      const quick = [small, small, small, small].map((body) => ask('quick', body));
      await Promise.all([...slow, ...quick]); // NOSONAR
      expect(order.join(' ')).toBe('slow quick quick quick quick slow slow');
    }
  });

  it('refuses a read someone waits for once enough of them wait', async () => {
    const page = { finalUrl: 'https://shop.test/' };
    vi.stubEnv('SITE_HEALTH_INTERACTIVE_INTERPRETATION_MAX_WAITING_PER_WORKSPACE', '2');
    vi.stubEnv('SITE_HEALTH_INTERACTIVE_INTERPRETATION_MAX_WAITING', '3');
    const read = (workspace: string) =>
      interpretingFor(workspace, () =>
        readPageDocumentAsync(Buffer.from('<main>Hi</main>'), page).then(
          () => 'read',
          interpretationLimit,
        ),
      );
    const reads = ['a', 'a', 'a', 'a', 'b', 'b'].map(read);
    vi.unstubAllEnvs();
    expect(await Promise.all(reads)).toEqual(['read', 'read', 'read', 'busy', 'read', 'busy']);
    expect(await read('a')).toBe('read');
  });

  it('refuses facts that would be too large to store', async () => {
    const page = { finalUrl: 'https://shop.test/' };
    const links = (count: number) =>
      extractFactsAsync(
        Buffer.from(
          `<base href="/${'a'.repeat(1950)}/">${'<a href="x">x</a>'.repeat(count)}<template>${'<a href="x">x</a>'.repeat(count)}</template>`,
        ),
        page,
        factSettings({}),
      );
    expect((await links(200)).has_html).toBe(true);
    expect(await links(800).then(() => null, interpretationLimit)).toBe('too_complex');
  });

  it('keeps the site and reports its research as degraded', async () => {
    expect(await resolveSite('example.com', html(DEEP))).toMatchObject({
      domain: 'example.com',
      page: null,
      warning: 'research_degraded',
    });
    expect((await resolveSite('example.com', html(nested(500)))).page?.text).toBe('Deep text');
  });

  it('reports a page it cannot turn into a document as unsupported', async () => {
    const result = await fetchPage(
      db,
      'https://example.test/deep',
      recordedSite({ '/deep': { body: DEEP } }),
    );
    expect(result).toMatchObject({ outcome: 'unsupported', reason: 'document_too_complex' });
  });

  it('rejects only the catalog row whose description is past them', async () => {
    const product = (handle: string, body_html: string) => ({
      title: handle,
      handle,
      body_html,
      product_type: 'Shoes > Road',
    });
    const page = JSON.stringify({
      products: [product('one', DEEP), product('two', '<b>Fine</b>')],
    });
    const file = {
      format: 'shopify' as const,
      content: JSON.stringify({ store: 'shop.test', pages: [page] }),
    };
    const items = [...(await catalogItemsAsync(file)).batches()].flat();
    expect(await catalogOutlineAsync(file)).toEqual([
      { kind: 'rejected' },
      { kind: 'item', paths: [['Shoes', 'Road']] },
    ]);
    expect(items.map((item) => [item.row_number, item.kind])).toEqual([
      [1, 'rejected'],
      [2, 'item'],
    ]);
    expect(await shopifyProductCountAsync(page)).toBe(2);
    expect(await shopifyProductCountAsync('{"products":1}')).toBeNull();
    await expect(catalogItemsAsync({ format: 'csv', content: '  ' })).rejects.toMatchObject({
      status: 422,
      message: 'The file is empty',
    });
  });
});

async function listed(texts: AsyncIterable<string>) {
  const list: string[] = [];
  for await (const text of texts) list.push(text);
  return list;
}

describe('a store catalog read in parts', () => {
  const limits: { alone_min_chars: number } = policy.commerce.catalog_read;
  const whole = limits.alone_min_chars;
  const names = ['One', 'Two "},{" quoted', 'Three', 'Four', 'Five'];
  const contents = {
    shopify: JSON.stringify({
      store: 'shop.test',
      pages: names.map((title) => JSON.stringify({ products: [{ title, handle: 'x' }, {}] })),
    }),
    bigcommerce: `{"store":{"url":"https://shop.test","currency":"USD"},"categories":[{"id":1,"name":"Shoes"},{"id":2,"name":"Road","parent_id":1},{"id":3,"name":"Unused"}],"brands":[{"id":7,"name":"Acme"}],"products":[${names
      .map((name) => JSON.stringify({ name, brand_id: 7, categories: [2] }))
      .join(',\n')}]}`,
  };

  it.each([
    { format: 'shopify', rejected: [2, 4, 6, 8, 10], paths: [], brand: undefined },
    { format: 'bigcommerce', rejected: [], paths: [['Shoes', 'Road']], brand: 'Acme' },
  ] as const)(
    'gives the $format rows once, in order',
    async ({ format, rejected, paths, brand }) => {
      limits.alone_min_chars = 300;
      try {
        const catalog = await catalogItemsAsync({ format, content: contents[format] });
        const items = [...catalog.batches()].flat();
        const read = items.filter((item) => item.kind === 'item');
        expect(read.map((item) => item.values.name)).toEqual(names);
        expect(read[4]?.paths).toEqual(paths);
        expect(read[4]?.values.brand).toBe(brand);
        expect(items.map((item) => item.row_number)).toEqual(
          Array.from({ length: names.length + rejected.length }, (_, index) => index + 1),
        );
        expect(
          items.filter((item) => item.kind === 'rejected').map((item) => item.row_number),
        ).toEqual(rejected);
      } finally {
        limits.alone_min_chars = whole;
      }
    },
  );

  it.each([
    { pages: 'one page', description: 150 },
    { pages: 'rows that stay under the limit without their names', description: 40 },
  ])('keeps the parts of a synced store small: $pages', async ({ description }) => {
    const products = Array.from({ length: 12 }, (_, index) => ({
      name: `Shoe ${index}`,
      description: 'x'.repeat(description),
      categories: [index + 1],
    }));
    const categories = products.map((_, index) => ({ id: index + 1, name: 'C'.repeat(60) }));
    const store = { url: 'https://shop.test', currency: 'USD' };
    const content = await fetchBigCommerceCatalog(
      { credential: { storeHash: STORE_HASH, token: STORE_TOKEN }, fallbackUrl: store.url },
      { fetch: storeApi({ products: () => products }).fetch, sleep: async () => {} },
    );
    const [opening = '', ...rows] = await listed(content);
    const pieces = [opening.replace('"store"', `"padding":"${'x'.repeat(1500)}","store"`), ...rows];
    limits.alone_min_chars = 1500;
    try {
      const parts = await listed(
        catalogParts('bigcommerce', pieces, () =>
          Promise.resolve(bigCommerceHead({ store, categories, brands: [] })),
        ),
      );
      expect(parts.filter((part) => part.length >= 1500)).toEqual([]);
      expect(
        parts.flatMap((part) => JSON.parse(part).products.map((row: { name: string }) => row.name)),
      ).toEqual(products.map((product) => product.name));
    } finally {
      limits.alone_min_chars = whole;
    }
  });

  it.each([30, 50])('reads the categories of a store once, for %i products', async (count) => {
    const categories = Array.from({ length: 50 }, (_, id) => ({ id: id + 1, name: `C${id + 1}` }));
    const store = { url: 'https://shop.test', currency: 'USD' };
    const rows = Array.from({ length: count }, (_, index) =>
      JSON.stringify({ name: 'x'.repeat(150), brand_id: 9, categories: [index + 1] }),
    );
    const head = JSON.stringify({ store, categories, brands: [] }).slice(0, -1);
    const heads: string[] = [];
    limits.alone_min_chars = 2000;
    try {
      const parts: string[] = [];
      const pieces = [`${head},"products":[${rows.join(',\n')}]}`];
      for await (const part of catalogParts('bigcommerce', pieces, (text) => {
        heads.push(text);
        return Promise.resolve(bigCommerceHead({ store, categories, brands: [] }));
      }))
        parts.push(part);
      expect(heads).toEqual([`${head},"products":[`]);
      expect(parts.length).toBeGreaterThan(count / 10);
      expect(parts.filter((part) => part.length >= 2000)).toEqual([]);
      expect(parts.flatMap((part) => JSON.parse(part).categories)).toEqual(
        categories.slice(0, count),
      );
    } finally {
      limits.alone_min_chars = whole;
    }
  });
});

it('keeps a bounded number of icons, field characters and headings from one page', () => {
  const limits = policy.brand_evidence;
  const icons = Array.from(
    { length: 200 },
    (_value, index) => `<link rel="icon" href="/${index}">`,
  );
  const page = extractPage(
    Buffer.from(
      `<title>${'t'.repeat(9000)}</title><link rel="icon" href="/0">${icons.join('')}<p>Text</p>`,
    ),
    'https://example.com/',
  );
  expect(page.icons).toHaveLength(limits.max_icons);
  expect(new Set(page.icons).size).toBe(limits.max_icons);
  expect(page.title).toHaveLength(limits.max_field_chars);
  const { headings } = extractSourcePage(Buffer.from('<h2>Plan</h2>'.repeat(5000))).facts;
  expect(headings).toHaveLength(policy.source_pages.max_headings);
});

it('judges crawler access off the event loop, and names none when the time limit ends it', async () => {
  const sample = {
    origin: 'https://example.test',
    status: 200,
    body: 'User-agent: *\nDisallow: /private/',
    truncated: false,
    urls: ['https://example.test/', 'https://example.test/private/a'],
  };
  const judged = await crawlerPoliciesAsync(sample);
  expect(Object.keys(judged)).toEqual(policy.crawlers.bots.map((bot) => bot.bot_id));
  for (const answer of Object.values(judged))
    expect(answer).toEqual({
      policy: 'restricted',
      evaluated_url_count: 2,
      disallowed_url_count: 1,
    });
  const body = `User-agent: *\n${'Disallow: /*a*b*c*d\n'.repeat(20_000)}`;
  vi.stubEnv('SITE_HEALTH_INTERPRETATION_JOB_TIMEOUT_SECONDS', '0.001');
  try {
    expect(await crawlerPoliciesAsync({ ...sample, body })).toEqual({});
  } finally {
    vi.unstubAllEnvs();
  }
});

it('lets other work run between the items of a long list, and stops when it is aborted', async () => {
  const controller = new AbortController();
  const visited: number[] = [];
  const busy = (item: number) => {
    visited.push(item);
    const until = performance.now() + 10;
    while (performance.now() < until);
  };
  setImmediate(() => controller.abort(new Error('lease lost')));
  const items = Array.from({ length: 500 }, (_, index) => index);
  await expect(forEachYielding(items, busy, controller.signal)).rejects.toThrow('lease lost');
  expect(visited.length).toBeLessThan(items.length);
  visited.length = 0;
  await forEachYielding(items.slice(0, 5), busy);
  expect(visited).toEqual([0, 1, 2, 3, 4]);
});
