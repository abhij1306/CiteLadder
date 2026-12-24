import { policy } from '../config.ts';
import { providerRetries } from '../config/provider-retries.ts';
import type { Database } from '../db/database.ts';
import { ApiError } from '../errors.ts';
import { HeldText } from '../held-text.ts';
import { retryAfterSeconds } from '@citeladder/contracts/retry-after';
import { freeCallRetryStatus } from '../models/http.ts';
import { withRetries } from '../providers/retry.ts';
import { FetchError, fetchWebsite, type WebsiteFetcher } from '../safe-fetch.ts';
import {
  isInterpretationLimit,
  shopifyProductCountAsync,
} from '../site-health/analysis/off-thread.ts';
import { authorizeAcquisition } from '../web-evidence/acquisition.ts';
import { isOwnedHost, ownedHosts } from './discovery-validation.ts';
import type { CommerceScope } from './reads.ts';

const shopify = policy.commerce.catalog_sources.shopify;

function storeHost(value: string): string {
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//iu.test(value) ? value : `https://${value}`);
    return url.hostname.toLowerCase().replace(/\.$/u, '');
  } catch {
    throw new ApiError(422, 'Enter the store as a domain, like shop.example.com', {
      code: 'commerce_invalid',
    });
  }
}

const hosted = (host: string) =>
  host.endsWith(shopify.hosted_suffix) && host.length > shopify.hosted_suffix.length;

function unavailable(message: string): never {
  throw new ApiError(422, message, { code: 'commerce_store_unavailable' });
}

class StoreRefusal extends Error {
  readonly status: number;
  readonly retryAfterSeconds: number | undefined;
  constructor(status: number, retryAfter: string | undefined) {
    super(`The store answered HTTP ${status} for its product list`);
    this.status = status;
    this.retryAfterSeconds = retryAfterSeconds(retryAfter);
  }
}

const storeRetry = (error: unknown) => {
  if (error instanceof StoreRefusal) return freeCallRetryStatus(error.status) ? error : null;
  return error instanceof FetchError || isTimeout(error) ? null : {};
};
const isTimeout = (error: unknown) => error instanceof Error && error.name === 'TimeoutError';

async function fetchPage(
  url: string,
  context: {
    db: Database;
    fetcher: WebsiteFetcher;
    allowed: (host: string) => boolean;
    signal: AbortSignal;
  },
): Promise<{ host: string; body: string }> {
  try {
    const read = async () => {
      const page = await context.fetcher(url, {
        maxBytes: shopify.page_max_bytes,
        timeoutSeconds: shopify.timeout_seconds,
        redirects: shopify.redirects,
        signal: context.signal,
        contentTypes: shopify.content_types,
        headerNames: ['retry-after'],
        authorize: async (next) => {
          if (!context.allowed(next.hostname.toLowerCase())) throw new FetchError('out_of_scope');
          await authorizeAcquisition(context.db, next);
        },
      });
      if (page.status !== 200) throw new StoreRefusal(page.status, page.headers?.['retry-after']);
      return page;
    };
    const response = await withRetries(read, {
      policy: providerRetries.store_page,
      advise: storeRetry,
      signal: context.signal,
    });
    return {
      host: new URL(response.url).hostname.toLowerCase(),
      body: response.body.toString('utf8'),
    };
  } catch (error) {
    if (error instanceof StoreRefusal) return unavailable(error.message);
    return unavailable(
      error instanceof FetchError
        ? `The store could not be read (${error.code})`
        : 'The store could not be read',
    );
  }
}

async function pageProducts(body: string): Promise<number> {
  const count = await shopifyProductCountAsync(body).catch((error: unknown) => {
    if (isInterpretationLimit(error)) return null;
    throw error;
  });
  return count ?? unavailable('The store did not return a Shopify product list');
}

async function listsMore(
  host: string,
  context: Parameters<typeof fetchPage>[1],
  caller?: AbortSignal,
) {
  const next = shopify.max_pages * shopify.page_size + 1;
  try {
    const { body } = await fetchPage(`https://${host}/products.json?limit=1&page=${next}`, context);
    return (await pageProducts(body)) > 0;
  } catch (error) {
    if (error instanceof ApiError && !caller?.aborted) return true;
    throw error;
  }
}

export async function fetchShopifyStore(
  db: Database,
  scope: CommerceScope,
  store: string,
  { fetcher = fetchWebsite, signal }: { fetcher?: WebsiteFetcher; signal?: AbortSignal } = {},
): Promise<{ host: string; content: HeldText; partial: boolean }> {
  const owned = await ownedHosts(db, scope);
  const allowed = (host: string) => hosted(host) || isOwnedHost(host, owned);
  const requested = storeHost(store);
  if (!allowed(requested))
    throw new ApiError(
      422,
      "Only the project's own domains or a .myshopify.com store can be imported",
      { code: 'commerce_store_not_allowed' },
    );
  const deadline = AbortSignal.timeout(shopify.deadline_seconds * 1000);
  const context = {
    db,
    fetcher,
    allowed,
    signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
  };
  const content = new HeldText();
  let host = requested;
  let total = 0;
  let partial: boolean | null = null;
  for (let page = 1; partial === null && page <= shopify.max_pages; page++) {
    const url = `https://${host}/products.json?limit=${shopify.page_size}&page=${page}`;
    const fetched = await fetchPage(url, context); // NOSONAR
    host = fetched.host;
    if (page === 1) await content.add(`{"store":${JSON.stringify(host)},"pages":[`);
    total += Buffer.byteLength(fetched.body, 'utf8');
    if (total > shopify.max_total_bytes) {
      partial = true;
      break;
    }
    const count = await pageProducts(fetched.body); // NOSONAR
    await content.add(`${page === 1 ? '' : ','}${JSON.stringify(fetched.body)}`); // NOSONAR
    if (count < shopify.page_size) partial = false;
  }
  partial ??= await listsMore(host, context, signal);
  await content.add(']}');
  return { host, content, partial };
}
