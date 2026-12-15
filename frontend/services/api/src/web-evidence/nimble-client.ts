import type { z } from 'zod';

import type { MeteredFeature } from '../billing/ai-pricing.ts';
import type { Meter } from '../billing/metering.ts';
import { policy } from '../config.ts';
import { ConfigError } from '../config/config-error.ts';
import { resolveSettingSpec, settingValues, type SettingSource } from '../config/settings.ts';
import { assertMetered } from '../models/meter-scope.ts';

const config = policy.web_map;

export function nimbleSettings(env: SettingSource = process.env) {
  const values = settingValues(config.settings, env);
  const ceiling = resolveSettingSpec(policy.site_health.settings.max_discovery_urls, env);
  if (values.web_map_limit > ceiling)
    throw new ConfigError('WEB_MAP_LIMIT must not exceed SITE_HEALTH_MAX_DISCOVERY_URLS');
  return values;
}
export type NimbleSettings = ReturnType<typeof nimbleSettings>;
export type NimbleClient = { settings: NimbleSettings; transport: typeof fetch };
type NimbleRequest<T> = Readonly<{
  url: string;
  failure: string;
  schema: z.ZodType<T>;
  body?: unknown;
  signal?: AbortSignal;
}>;

export async function nimbleRequest<T>(
  client: NimbleClient,
  request: NimbleRequest<T>,
): Promise<T> {
  const { settings, transport } = client;
  const timeout = AbortSignal.timeout(settings.web_map_request_timeout_seconds * 1000);
  const posting = request.body !== undefined;
  const response = await transport(request.url, {
    method: posting ? 'POST' : 'GET',
    headers: {
      authorization: `Bearer ${settings.nimble_api_key}`,
      accept: 'application/json',
      ...(posting ? { 'content-type': 'application/json' } : {}),
    },
    ...(posting ? { body: JSON.stringify(request.body) } : {}),
    redirect: 'error',
    signal: request.signal ? AbortSignal.any([request.signal, timeout]) : timeout,
  });
  if (!response.ok) throw new Error(request.failure);
  return request.schema.parse(await response.json());
}

export function meteredNimbleRequest<T>(
  client: NimbleClient,
  metering: Readonly<{ meter: Meter; feature: MeteredFeature; model: string; requests?: number }>,
  request: NimbleRequest<T>,
) {
  const { meter, feature, ...spec } = metering;
  return meter.call(feature, { provider: config.provider, ...spec }, async () => {
    assertMetered(config.provider);
    return { value: await nimbleRequest(client, request), usage: null };
  });
}
