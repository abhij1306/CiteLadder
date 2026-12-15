import { describe, expect, it, vi } from 'vitest';

import recorded from './fixtures/web-map/nimble-map.json' with { type: 'json' };
import { recordingMeter } from './meter-fixtures.ts';
import { FetchError } from '../src/safe-fetch.ts';
import { nimbleSettings } from '../src/web-evidence/nimble-client.ts';
import { urlMap } from '../src/web-evidence/url-map.ts';

const settings = { ...nimbleSettings({}), nimble_api_key: 'test-only' };

function mapper(reply: () => Response, overrides: { authorize?: () => Promise<void> } = {}) {
  const { meter, features } = recordingMeter();
  const transport = vi.fn(async (_url: unknown, _init?: RequestInit) => reply());
  const mapSite = urlMap({
    authorize: overrides.authorize ?? (async () => {}),
    meter,
    transport,
    settings,
  });
  return { mapSite, transport, features };
}

describe('mapSite', () => {
  it('posts the documented Nimble request and returns the deduplicated web URLs', async () => {
    const { mapSite, transport, features } = mapper(() => Response.json(recorded));
    const result = await mapSite('https://shop.example/some/page?q=1', {
      sitemap: 'skip',
      limit: 500,
    });
    expect(result).toEqual({
      urls: [
        'https://shop.example/',
        'https://shop.example/products/kettle',
        'https://shop.example/about',
      ],
      provider: 'nimble',
      provider_version: 'nimble-map-v2',
      partial: false,
    });
    expect(features).toEqual(['site_discovery']);
    const [url, init] = transport.mock.calls[0]!;
    expect(url).toBe('https://sdk.nimbleway.com/v2/map');
    expect(init?.method).toBe('POST');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer test-only');
    expect(JSON.parse(String(init?.body))).toEqual({
      url: 'https://shop.example',
      sitemap: 'skip',
      limit: 500,
      domain_filter: 'domain',
    });
  });

  it('keeps a failed, a truncated and an empty map distinct', async () => {
    const unfinished = mapper(() => Response.json({ ...recorded, success: false }));
    expect(
      (await unfinished.mapSite('https://shop.example', { sitemap: 'only', limit: 500 })).partial,
    ).toBe(true);

    const truncated = mapper(() => Response.json(recorded));
    const capped = await truncated.mapSite('https://shop.example', { sitemap: 'only', limit: 2 });
    expect(capped).toMatchObject({
      urls: ['https://shop.example/', 'https://shop.example/products/kettle'],
      partial: true,
    });
    expect(JSON.parse(String(truncated.transport.mock.calls[0]![1]?.body)).limit).toBe(2);

    const empty = mapper(() => Response.json({ ...recorded, links: [] }));
    expect(
      await empty.mapSite('https://shop.example', { sitemap: 'only', limit: 500 }),
    ).toMatchObject({ urls: [], partial: false });

    const refused = mapper(() => new Response('{}', { status: 402 }));
    await expect(
      refused.mapSite('https://shop.example', { sitemap: 'only', limit: 500 }),
    ).rejects.toThrow('web_map_failed');

    const malformed = mapper(() => Response.json({ links: 'none' }));
    await expect(
      malformed.mapSite('https://shop.example', { sitemap: 'only', limit: 500 }),
    ).rejects.toThrow();
  });

  it('never calls the provider for a blocked domain, a missing key or a non-web origin', async () => {
    const blocked = mapper(() => Response.json(recorded), {
      authorize: async () => {
        throw new FetchError('acquisition_unavailable');
      },
    });
    await expect(
      blocked.mapSite('https://shop.example', { sitemap: 'skip', limit: 10 }),
    ).rejects.toThrow('acquisition_unavailable');

    const { meter, features } = recordingMeter();
    const transport = vi.fn(async () => Response.json(recorded));
    const keyless = urlMap({
      authorize: async () => {},
      meter,
      transport,
      settings: nimbleSettings({}),
    });
    await expect(keyless('https://shop.example', { sitemap: 'skip', limit: 10 })).rejects.toThrow(
      'web_map_unavailable',
    );
    await expect(keyless('ftp://shop.example', { sitemap: 'skip', limit: 10 })).rejects.toThrow(
      'web_map_invalid_origin',
    );
    expect(blocked.transport).not.toHaveBeenCalled();
    expect(transport).not.toHaveBeenCalled();
    expect(features).toEqual([]);
  });
});

describe('nimbleSettings', () => {
  it('rejects a limit above the Site Health discovery cap', () => {
    expect(() => nimbleSettings({ SITE_HEALTH_MAX_DISCOVERY_URLS: '100' })).toThrow(
      'WEB_MAP_LIMIT',
    );
    const lowered = { SITE_HEALTH_MAX_DISCOVERY_URLS: '100', WEB_MAP_LIMIT: '100' };
    expect(nimbleSettings(lowered).web_map_limit).toBe(100);
  });
});
