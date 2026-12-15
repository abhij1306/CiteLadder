import { policy } from '../config.ts';
import { failureFacts, getLogger } from '../logging.ts';
import { candidate, crawlScope } from './frontier.ts';
import type { ListedUrl } from './sitemap-walk.ts';
import type { Crawl, SiteTaskContext } from './site-task.ts';
import { trackedOrder } from './tracked-set.ts';
import { classifyUrlAdmission } from './url-admission.ts';

const config = policy.web_map;
const logger = getLogger('site_health.setup');

export type UrlMapFacts =
  | {
      state: 'mapped';
      provider: string;
      provider_version: string;
      url_count: number;
      partial: boolean;
    }
  | { state: 'failed'; provider: string; provider_version: string; error: string };

function mappedUrls(urls: readonly string[], crawl: Crawl, known: ReadonlySet<string>) {
  const scope = crawlScope(crawl);
  const found = new Map<string, ListedUrl>();
  for (const url of urls) {
    const admission = classifyUrlAdmission(url, scope);
    if (!admission.accepted || !admission.url) continue;
    if (known.has(admission.hash) || found.has(admission.hash)) continue;
    found.set(admission.hash, {
      item: candidate(admission, {
        url: admission.url,
        hash: admission.hash,
        sourceKind: 'map',
      }),
      lastmod: null,
      declaredKind: null,
    });
  }
  return [...found.values()].toSorted((a, b) => trackedOrder(a.item, b.item));
}

const failureCode = (error: unknown) =>
  error instanceof Error && error.message.startsWith('web_map_') ? error.message : 'web_map_failed';

export async function mapListing(
  ctx: SiteTaskContext,
  crawl: Crawl,
  site: { origin: string; limit: number; sitemap: 'skip' | 'only'; known?: ReadonlySet<string> },
): Promise<{ listed: ListedUrl[]; facts: UrlMapFacts }> {
  try {
    const map = await ctx.mapSite(crawl.workspace_id)(site.origin, {
      sitemap: site.sitemap,
      limit: site.limit,
      signal: ctx.signal,
    });
    const listed = mappedUrls(map.urls, crawl, site.known ?? new Set());
    return {
      listed,
      facts: {
        state: 'mapped',
        provider: map.provider,
        provider_version: map.provider_version,
        url_count: listed.length,
        partial: map.partial,
      },
    };
  } catch (error) {
    if (ctx.signal.aborted) throw error;
    const code = failureCode(error);
    logger.warning('site_health_url_map_failed', {
      crawl_id: crawl.id,
      ...failureFacts(error),
      map_error: code,
    });
    return {
      listed: [],
      facts: {
        state: 'failed',
        provider: config.provider,
        provider_version: config.provider_version,
        error: code,
      },
    };
  }
}
