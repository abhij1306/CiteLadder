import { z } from 'zod';

import type { Meter } from '../models/metering.ts';
import { policy } from '../config.ts';
import { meteredNimbleRequest, nimbleSettings, type NimbleSettings } from './nimble-client.ts';

const config = policy.web_map;

const mapResponse = z.object({
  task_id: z.string(),
  success: z.boolean(),
  links: z.array(z.object({ url: z.string() })),
});

export type SiteMap = {
  urls: string[];
  provider: typeof config.provider;
  provider_version: string;
  partial: boolean;
};

function siteUrls(links: readonly { url: string }[], limit: number) {
  const urls = new Set<string>();
  for (const link of links) {
    if (!URL.canParse(link.url)) continue;
    const url = new URL(link.url);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') continue;
    url.hash = '';
    urls.add(url.href);
  }
  return [...urls].slice(0, limit);
}

export type MapSite = ReturnType<typeof urlMap>;

export function urlMap(context: {
  authorize: (url: URL) => Promise<void>;
  meter: Meter;
  transport?: typeof fetch;
  settings?: NimbleSettings;
}) {
  const { authorize, meter, transport = fetch, settings = nimbleSettings() } = context;
  return async function mapSite(
    origin: string,
    options: Readonly<{ sitemap: 'skip' | 'only'; limit: number; signal?: AbortSignal }>,
  ): Promise<SiteMap> {
    const site = new URL(origin);
    if (site.protocol !== 'https:' && site.protocol !== 'http:')
      throw new Error('web_map_invalid_origin');
    await authorize(site);
    if (!settings.nimble_api_key) throw new Error('web_map_unavailable');
    const limit = Math.max(1, Math.min(options.limit, settings.web_map_limit));
    const body = await meteredNimbleRequest(
      { settings, transport },
      { meter, feature: 'site_discovery', model: config.provider_version },
      {
        url: config.endpoint,
        failure: 'web_map_failed',
        schema: mapResponse,
        maxBytes: config.max_response_bytes,
        signal: options.signal,
        body: {
          url: site.origin,
          sitemap: options.sitemap,
          limit,
          domain_filter: config.domain_filter,
        },
      },
    );
    return {
      urls: siteUrls(body.links, limit),
      provider: config.provider,
      provider_version: config.provider_version,
      partial: !body.success || body.links.length >= limit,
    };
  };
}
