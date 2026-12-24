import { afterAll, describe, expect, it } from 'vitest';
import { sql } from 'kysely';

import { policy } from '../src/config.ts';
import { stageImport } from '../src/commerce/import.ts';
import { fetchShopifyStore } from '../src/commerce/shopify-store.ts';
import { FetchError, type WebsiteFetcher } from '../src/safe-fetch.ts';
import { applyStaged, catalogFile, scopeOf, storedCatalog } from './commerce-support.ts';
import { testDatabase } from './support.ts';
import { VisibilityFixtures } from './visibility-fixtures.ts';

const db = testDatabase();
const fixtures = new VisibilityFixtures(db);
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

const { categoryTree, products } = storedCatalog(db);

describe('Shopify storefronts', () => {
  const PAGE = catalogFile('shopify-products.json');
  const storefront =
    (calls: string[], redirectTo?: string): WebsiteFetcher =>
    async (url, options) => {
      calls.push(url);
      if (redirectTo) await options.authorize?.(new URL(redirectTo));
      return { url, status: 200, contentType: 'application/json', body: Buffer.from(PAGE) };
    };

  it('asks a busy store for the same page again', async () => {
    const t = await fixtures.tenant();
    const calls: string[] = [];
    const answer = storefront(calls);
    const fetcher: WebsiteFetcher = async (url, options) => {
      const page = await answer(url, options);
      return calls.length === 1 ? { ...page, status: 429, headers: { 'retry-after': '0' } } : page;
    };
    const store = await fetchShopifyStore(db, scopeOf(t), 'acme.myshopify.com', { fetcher });
    expect(calls).toHaveLength(2);
    expect(store.host).toBe('acme.myshopify.com');
  });

  it('fetch the store’s products.json page by page and import its products', async () => {
    const t = await fixtures.tenant();
    const scope = scopeOf(t);
    const calls: string[] = [];
    const store = await fetchShopifyStore(db, scope, 'https://Acme.myshopify.com/', {
      fetcher: storefront(calls),
    });
    expect(calls).toEqual(['https://acme.myshopify.com/products.json?limit=250&page=1']);
    const staged = await stageImport(db, scope, {
      format: 'shopify',
      content: store.content,
      label: store.host,
    });
    expect(staged).toMatchObject({ source_format: 'shopify', source_label: 'acme.myshopify.com' });
    expect(staged.categories.map((node) => node.name)).toEqual(['Running Shoes', 'Sale', 'Trail']);
    const result = await applyStaged(db, scope, staged.import_id, ['trail', 'sale']);
    expect(result).toMatchObject({ created: 2, rejected: 0 });
    expect(await categoryTree(t)).toEqual([['Running Shoes', null]]);
    expect(await products(t)).toEqual([
      expect.objectContaining({
        name: 'Trail Runner',
        canonical_url: 'https://acme.myshopify.com/products/trail-runner',
        price: '119.00',
        price_max: '129.00',
      }),
      expect.objectContaining({ name: 'Wool Sock', price: '12.00', price_max: null }),
    ]);
    const sources = await db
      .selectFrom('commerce_products')
      .select(sql<string>`field_sources->'price'->>'kind'`.as('kind'))
      .where('workspace_id', '=', t.workspaceId)
      .execute();
    expect(sources.map((row) => row.kind)).toEqual(['shopify', 'shopify']);
  });

  it.each([
    { store: 'lists one more product', more: 1, bytes: null, read: 10_000 },
    { store: 'lists no more products', more: 0, bytes: null, read: null },
    { store: 'refuses the next page', more: null, bytes: null, read: 10_000 },
    { store: 'passes the size limit', more: 1, bytes: 50_000, read: 1000 },
  ])('says how many products were read when the store $store', async ({ more, bytes, read }) => {
    const t = await fixtures.tenant();
    const shopify: { max_total_bytes: number } = policy.commerce.catalog_sources.shopify;
    const allowed = shopify.max_total_bytes;
    shopify.max_total_bytes = bytes ?? allowed;
    const fetcher: WebsiteFetcher = (url) => {
      const { searchParams } = new URL(url);
      const [limit, page] = [searchParams.get('limit'), Number(searchParams.get('page'))];
      const products = Array.from({ length: limit === '1' ? (more ?? 0) : 250 }, (_, index) => ({
        title: `Shoe ${page}-${index}`,
        handle: `shoe-${page}-${index}`,
      }));
      return Promise.resolve({
        url,
        status: limit === '1' && more === null ? 404 : 200,
        contentType: 'application/json',
        body: Buffer.from(JSON.stringify({ products })),
      });
    };
    try {
      const store = await fetchShopifyStore(db, scopeOf(t), 'acme.myshopify.com', { fetcher });
      const stage = await stageImport(db, scopeOf(t), {
        format: 'shopify',
        content: store.content,
        label: store.host,
        partial: store.partial,
      });
      expect(stage.products).toBe(read ?? 10_000);
      expect(stage.partial_catalog).toEqual(read === null ? undefined : { products_read: read });
    } finally {
      shopify.max_total_bytes = allowed;
    }
  });

  it('applies a stored catalog that is read back in pieces', async () => {
    const t = await fixtures.tenant();
    const scope = scopeOf(t);
    const limits: { alone_min_chars: number } = policy.commerce.catalog_read;
    const whole = limits.alone_min_chars;
    const fetcher: WebsiteFetcher = (url) => {
      const page = Number(new URL(url).searchParams.get('page'));
      const products = Array.from({ length: page === 3 ? 2 : 250 }, (_, index) => ({
        title: `Läufer 🏃 ${page}-${index}`,
        handle: `shoe-${page}-${index}`,
      }));
      return Promise.resolve({
        url,
        status: 200,
        contentType: 'application/json',
        body: Buffer.from(JSON.stringify({ products })),
      });
    };
    limits.alone_min_chars = 20_000;
    try {
      const { content, host } = await fetchShopifyStore(db, scope, 'acme.myshopify.com', {
        fetcher,
      });
      const staged = await stageImport(db, scope, { format: 'shopify', content, label: host });
      expect(staged).toMatchObject({ products: 502, rejected: 0 });
      expect(await applyStaged(db, scope, staged.import_id, [])).toMatchObject({
        created: 502,
        rejected: 0,
      });
      expect((await products(t)).map((row) => row.name)).toContain('Läufer 🏃 3-1');
    } finally {
      limits.alone_min_chars = whole;
    }
  });

  it('fetch only the project’s own hosts or a myshopify store, redirects included', async () => {
    const t = await fixtures.tenant({ websiteUrl: 'https://acme.example' });
    const scope = scopeOf(t);
    const calls: string[] = [];
    await expect(
      fetchShopifyStore(db, scope, 'rival.example', { fetcher: storefront(calls) }),
    ).rejects.toMatchObject({ status: 422, code: 'commerce_store_not_allowed' });
    expect(calls).toEqual([]);
    expect(
      (await fetchShopifyStore(db, scope, 'shop.acme.example', { fetcher: storefront(calls) }))
        .host,
    ).toBe('shop.acme.example');
    await expect(
      fetchShopifyStore(db, scope, 'acme.example', {
        fetcher: storefront([], 'https://rival.example/'),
      }),
    ).rejects.toMatchObject({
      status: 422,
      code: 'commerce_store_unavailable',
      message: `The store could not be read (${new FetchError('out_of_scope').code})`,
    });
  });
});

describe('store requests', () => {
  it('stop at a site the operator turned off, before asking it', async () => {
    const t = await fixtures.tenant({ websiteUrl: 'https://catalog-stop.test' });
    const asked: string[] = [];
    const fetcher: WebsiteFetcher = async (url, options) => {
      await options.authorize?.(new URL(url));
      asked.push(url);
      return {
        url,
        status: 200,
        contentType: 'application/json',
        body: Buffer.from('{"products":[]}'),
      };
    };
    const read = (host: string) => fetchShopifyStore(db, scopeOf(t), host, { fetcher });
    await db
      .insertInto('web_acquisition_controls')
      .values({
        domain: 'shop.catalog-stop.test',
        blocked: true,
        reason: 'test-only',
        actor_id: t.userId,
        updated_at: new Date(),
      })
      .execute();
    try {
      await expect(read('shop.catalog-stop.test')).rejects.toMatchObject({
        code: 'commerce_store_unavailable',
      });
      expect(asked).toEqual([]);
      await read('catalog-stop.test');
      expect(asked).toHaveLength(1);
    } finally {
      await db.deleteFrom('web_acquisition_controls').where('actor_id', '=', t.userId).execute();
    }
  });

  it('end when the caller goes away', async () => {
    const t = await fixtures.tenant();
    const gone = new AbortController();
    const fetcher: WebsiteFetcher = (_, { signal }) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('stopped')));
        gone.abort();
      });
    await expect(
      fetchShopifyStore(db, scopeOf(t), 'acme.myshopify.com', { fetcher, signal: gone.signal }),
    ).rejects.toMatchObject({ code: 'commerce_store_unavailable' });
  });

  it('end when the caller goes away while the store is asked for more', async () => {
    const t = await fixtures.tenant();
    const page = JSON.stringify({
      products: Array.from({ length: 250 }, (_, id) => ({
        id,
        title: `Shoe ${id}`,
        handle: `shoe-${id}`,
        variants: [],
      })),
    });
    const read = (signal?: AbortSignal, leave = () => {}) =>
      fetchShopifyStore(db, scopeOf(t), 'acme.myshopify.com', {
        signal,
        fetcher: async (url) => {
          if (url.includes('limit=1&')) {
            leave();
            throw new Error('stopped');
          }
          return { url, status: 200, contentType: 'application/json', body: Buffer.from(page) };
        },
      });
    expect((await read()).partial).toBe(true);
    const gone = new AbortController();
    await expect(read(gone.signal, () => gone.abort())).rejects.toMatchObject({
      code: 'commerce_store_unavailable',
    });
  });
});
