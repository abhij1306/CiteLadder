import type { Selectable, Updateable } from 'kysely';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { jsonObject, record } from '../db/json.ts';
import type { CommerceProducts } from '../generated/db-schema.ts';
import { lockedSource } from './catalog-store.ts';
import { priceSpan } from './catalog-rows.ts';
import { productPages, type CatalogPage } from './projection-facts.ts';
import type { CommerceScope } from './reads.ts';

export type CrawlPages = {
  crawlId: string;
  complete: boolean;
  kept: Set<string>;
  excluded: Set<string>;
};

export function pagePrices(pages: readonly CatalogPage[]) {
  const span = priceSpan(
    pages.flatMap((page) => [page.price, page.price_max ?? null].filter((price) => price !== null)),
  );
  const lists = pages.flatMap((page) => (page.list_price ? [page.list_price] : []));
  return {
    price: span.price ?? null,
    price_max: span.price_max ?? null,
    list_price: lists.length ? Math.max(...lists) : null,
  };
}

const stored = (value: string | number | null) => (value === null ? null : Number(value));
const crawled = (sources: Record<string, unknown>) =>
  record(sources.variants).kind === 'site_health';

function survivingPages(product: Selectable<CommerceProducts>, crawl: CrawlPages) {
  return productPages(product.variants).filter(
    (page) => crawl.kept.has(page.url) || (!crawl.excluded.has(page.url) && !crawl.complete),
  );
}

function pricesChanged(
  product: Selectable<CommerceProducts>,
  prices: ReturnType<typeof pagePrices>,
) {
  return (
    stored(product.price) !== prices.price ||
    stored(product.price_max) !== prices.price_max ||
    stored(product.list_price) !== prices.list_price
  );
}

function archived(
  product: Selectable<CommerceProducts>,
  sources: Record<string, unknown>,
  crawl: CrawlPages,
): Updateable<CommerceProducts> {
  if (product.lifecycle_state !== 'active' || lockedSource(sources.lifecycle_state)) return {};
  sources.lifecycle_state = {
    kind: 'site_health',
    source_id: crawl.crawlId,
    version: policy.commerce.projector_version,
  };
  return { lifecycle_state: 'archived', field_sources: JSON.stringify(sources) };
}

function canonical(
  product: Selectable<CommerceProducts>,
  pages: readonly CatalogPage[],
  taken: ReadonlySet<string>,
): Updateable<CommerceProducts> {
  if (pages.some((page) => page.url === product.canonical_url)) return {};
  const next = pages.find((page) => !taken.has(page.url)) ?? pages[0];
  if (!next) return {};
  return { canonical_url: next.url, ...(next.image_url ? { image_url: next.image_url } : {}) };
}

function reconciled(
  product: Selectable<CommerceProducts>,
  crawl: CrawlPages,
  taken: ReadonlySet<string>,
): Updateable<CommerceProducts> {
  const sources = jsonObject(product.field_sources, 'commerce_products.field_sources');
  if (!crawled(sources)) return {};
  const pages = survivingPages(product, crawl);
  if (!pages.length) return archived(product, sources, crawl);
  const prices = pagePrices(pages);
  const priced = !lockedSource(sources.price) && pricesChanged(product, prices);
  return {
    ...(pages.length === productPages(product.variants).length
      ? {}
      : { variants: JSON.stringify(pages) }),
    ...(priced ? prices : {}),
    ...canonical(product, pages, taken),
  };
}

export async function catalogReconciliation(
  db: Database,
  scope: CommerceScope,
  crawl: CrawlPages,
): Promise<{ id: string; update: Updateable<CommerceProducts> }[]> {
  const products = await db
    .selectFrom('commerce_products')
    .selectAll()
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .orderBy('id')
    .execute();
  const taken = new Set(products.map((product) => product.canonical_url));
  return products.flatMap((product) => {
    const update = reconciled(product, crawl, taken);
    return Object.keys(update).length ? [{ id: product.id, update }] : [];
  });
}
