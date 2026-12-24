import { vi } from 'vitest';

export const STORE_HASH = 'abc123';
export const STORE_TOKEN = 'recorded-bigcommerce-token';

const categories = [
  { id: 10, parent_id: 0, name: 'Footwear' },
  { id: 11, parent_id: 10, name: 'Running' },
  { id: 12, parent_id: 0, name: 'Sale' },
];
const brands = [{ id: 7, name: 'Acme' }];

export function storeProducts(): Record<string, unknown>[] {
  return [
    {
      id: 1,
      name: 'Trail Runner',
      sku: 'TR-1',
      upc: '0012345678905',
      gtin: '',
      mpn: 'MPN-TR',
      description: '<p>Grippy, <b>light</b> trail shoe</p>',
      brand_id: 7,
      categories: [11, 12],
      price: 130,
      calculated_price: 120,
      custom_url: { url: '/trail-runner/' },
      images: [
        { url_standard: 'https://cdn.example/trail-side.jpg', is_thumbnail: false, sort_order: 0 },
        { url_zoom: 'https://cdn.example/trail.jpg', is_thumbnail: true, sort_order: 1 },
      ],
      variants: [
        {
          sku: 'TR-1-9',
          upc: '111',
          price: null,
          calculated_price: 120,
          option_values: [{ label: '9' }],
        },
        {
          sku: 'TR-1-10',
          gtin: '222',
          price: 125,
          calculated_price: 125,
          option_values: [{ label: '10' }],
        },
      ],
    },
    {
      id: 2,
      name: 'Road Runner',
      sku: 'RR-1',
      gtin: '0099999999999',
      description: '',
      brand_id: 7,
      categories: [11],
      price: 89.5,
      calculated_price: null,
      custom_url: { url: '/road-runner/' },
      images: [],
      variants: [{ sku: 'RR-1', price: 89.5, calculated_price: 89.5, option_values: [] }],
    },
  ];
}

const page = (data: unknown[]) => ({
  data,
  meta: { pagination: { total_pages: 1, current_page: 1 } },
});

export function catalogPayload(products = storeProducts()) {
  return JSON.stringify({
    fetched_at: '2026-12-05T00:00:00.000Z',
    store: { hash: STORE_HASH, url: 'https://shop.acme.example', currency: 'usd' },
    categories,
    brands,
    products,
  });
}

type Reply = { status: number; body?: unknown; headers?: Record<string, string> };

export function storeApi(
  options: { products?: () => unknown[]; reply?: (path: string) => Reply | null } = {},
) {
  const calls: { path: string; token: string | null }[] = [];
  const respond = (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const path = url.pathname.replace(`/stores/${STORE_HASH}/`, '');
    const token = new Headers(init?.headers).get('x-auth-token');
    calls.push({ path, token });
    const custom = options.reply?.(path);
    if (custom)
      return new Response(JSON.stringify(custom.body ?? {}), {
        status: custom.status,
        headers: custom.headers,
      });
    if (
      url.hostname !== 'api.bigcommerce.com' ||
      !url.pathname.startsWith(`/stores/${STORE_HASH}/`)
    )
      return new Response('{}', { status: 404 });
    if (token !== STORE_TOKEN) return new Response('{}', { status: 401 });
    const bodies: Record<string, unknown> = {
      'v3/catalog/summary': { data: { inventory_count: 2 } },
      'v2/store': { name: 'Acme Store', secure_url: 'https://shop.acme.example', currency: 'USD' },
      'v3/catalog/categories': page(categories),
      'v3/catalog/brands': page(brands),
      'v3/catalog/products': page(options.products?.() ?? storeProducts()),
    };
    const body = bodies[path];
    return body === undefined
      ? new Response('{}', { status: 404 })
      : new Response(JSON.stringify(body), { status: 200 });
  };
  const fetch = vi.fn((input: string | URL | Request, init?: RequestInit) => {
    init?.signal?.throwIfAborted();
    return Promise.resolve(respond(input, init));
  });
  return { fetch, calls, io: { fetch: fetch as typeof globalThis.fetch, sleep: async () => {} } };
}
