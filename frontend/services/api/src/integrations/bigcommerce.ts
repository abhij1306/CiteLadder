import { z } from 'zod';

import { policy } from '../config.ts';
import { IntegrationError } from './client.ts';

const limits = policy.commerce.catalog_sources.bigcommerce;

export type BigCommerceCredential = Readonly<{ storeHash: string; token: string }>;
export type BigCommerceIO = Readonly<{
  fetch: typeof fetch;
  sleep: (milliseconds: number) => Promise<void>;
}>;

export const bigCommerceIO: BigCommerceIO = {
  fetch: (...args) => fetch(...args),
  sleep: (milliseconds) =>
    new Promise((resolve) => {
      setTimeout(resolve, milliseconds);
    }),
};

const pageSchema = z.object({
  data: z.array(z.unknown()),
  meta: z.object({ pagination: z.object({ total_pages: z.number().int() }) }),
});
const storeSchema = z.object({
  name: z.string().nullish(),
  secure_url: z.string().nullish(),
  currency: z.string().nullish(),
});

type Session = {
  credential: BigCommerceCredential;
  io: BigCommerceIO;
  deadline: AbortSignal;
  bytes: number;
};

const session = (credential: BigCommerceCredential, io: BigCommerceIO): Session => ({
  credential,
  io,
  deadline: AbortSignal.timeout(limits.deadline_seconds * 1000),
  bytes: 0,
});

const malformed = () =>
  new IntegrationError('provider_api_error', 'BigCommerce returned an unreadable response');

function failure(status: number): IntegrationError {
  if (status === 401)
    return new IntegrationError(
      'grant_auth_failed',
      'BigCommerce refused the API token',
      false,
      null,
      401,
    );
  if (status === 403)
    return new IntegrationError(
      'grant_auth_failed',
      'The API token cannot read products from this store',
      false,
      null,
      403,
    );
  if (status === 404)
    return new IntegrationError(
      'store_not_found',
      'BigCommerce has no store with this hash',
      false,
      null,
      404,
    );
  return new IntegrationError(
    'provider_api_error',
    `BigCommerce answered HTTP ${status}`,
    status >= 500,
    null,
    status,
  );
}

function resetSeconds(response: Response): number {
  const milliseconds = Number(response.headers.get('x-rate-limit-time-reset-ms'));
  return Number.isFinite(milliseconds) && milliseconds > 0 ? Math.ceil(milliseconds / 1000) : 1;
}

async function send(context: Session, path: string): Promise<Response> {
  const url = `${limits.api_base}${context.credential.storeHash}/${path}`;
  for (let attempt = 0; ; attempt += 1) {
    let response: Response;
    try {
      response = await context.io.fetch(url, {
        headers: { 'X-Auth-Token': context.credential.token, Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.any([
          context.deadline,
          AbortSignal.timeout(limits.timeout_seconds * 1000),
        ]),
      });
    } catch {
      throw new IntegrationError('provider_api_error', 'BigCommerce could not be reached', true);
    }
    if (response.status !== 429) return response;
    const wait = resetSeconds(response);
    if (attempt >= limits.rate_limit_retries || wait > limits.rate_limit_wait_max_seconds)
      throw new IntegrationError(
        'provider_rate_limited',
        'BigCommerce rate limit reached',
        true,
        wait,
        429,
      );
    await context.io.sleep(wait * 1000); // NOSONAR
  }
}

async function bodyText(context: Session, response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  try {
    let chunk = await reader.read();
    while (!chunk.done) {
      context.bytes += chunk.value.byteLength;
      if (context.bytes > limits.max_total_bytes) {
        await reader.cancel(); // NOSONAR
        throw new IntegrationError('payload_too_large', 'The store catalog exceeds the size limit');
      }
      text += decoder.decode(chunk.value, { stream: true });
      chunk = await reader.read(); // NOSONAR
    }
  } catch (error) {
    if (error instanceof IntegrationError) throw error;
    throw new IntegrationError('provider_api_error', 'BigCommerce stopped mid-response', true);
  }
  return text + decoder.decode();
}

async function body(context: Session, response: Response): Promise<unknown> {
  const text = await bodyText(context, response);
  try {
    return JSON.parse(text);
  } catch {
    throw malformed();
  }
}

async function read(context: Session, path: string): Promise<unknown> {
  const response = await send(context, path);
  if (!response.ok) throw failure(response.status);
  return body(context, response);
}

async function pages(context: Session, path: string): Promise<unknown[]> {
  const items: unknown[] = [];
  const joiner = path.includes('?') ? '&' : '?';
  for (let page = 1; page <= limits.max_pages; page += 1) {
    const parsed = pageSchema.safeParse(
      await read(context, `${path}${joiner}limit=${limits.page_size}&page=${page}`), // NOSONAR
    );
    if (!parsed.success) throw malformed();
    items.push(...parsed.data.data);
    if (page >= parsed.data.meta.pagination.total_pages) return items;
  }
  throw new IntegrationError('payload_too_large', 'The store catalog exceeds the page limit');
}

async function storeInfo(context: Session) {
  const response = await send(context, 'v2/store');
  if (response.status === 403) return null;
  if (!response.ok) throw failure(response.status);
  const parsed = storeSchema.safeParse(await body(context, response));
  if (!parsed.success) throw malformed();
  return parsed.data;
}

export async function verifyBigCommerceStore(
  credential: BigCommerceCredential,
  io: BigCommerceIO = bigCommerceIO,
): Promise<{ label: string }> {
  const context = session(credential, io);
  await read(context, 'v3/catalog/summary');
  const store = await storeInfo(context);
  return { label: store?.name?.trim() || credential.storeHash };
}

export async function fetchBigCommerceCatalog(
  input: { credential: BigCommerceCredential; fallbackUrl: string },
  io: BigCommerceIO = bigCommerceIO,
): Promise<string> {
  const context = session(input.credential, io);
  const store = await storeInfo(context);
  const categories = await pages(context, 'v3/catalog/categories');
  const brands = await pages(context, 'v3/catalog/brands');
  const products = await pages(
    context,
    'v3/catalog/products?is_visible=true&include=variants,images',
  );
  return JSON.stringify({
    fetched_at: new Date().toISOString(),
    store: {
      hash: input.credential.storeHash,
      url: store?.secure_url || input.fallbackUrl,
      currency: store?.currency ?? '',
    },
    categories,
    brands,
    products,
  });
}
