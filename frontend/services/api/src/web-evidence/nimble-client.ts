import { retryAfterSeconds } from '@citeladder/contracts/retry-after';
import type { z } from 'zod';

import type { MeteredFeature } from '../models/pricing.ts';
import type { Meter } from '../models/metering.ts';
import { policy } from '../config.ts';
import { ConfigError } from '../config/config-error.ts';
import { resolveSettingSpec, settingValues, type SettingSource } from '../config/settings.ts';
import { providerRetries } from '../config/provider-retries.ts';
import { freeCallRetryStatus } from '../models/http.ts';
import { bodyFailure, boundedJson, discardBody } from '../providers/response.ts';
import { neverSent, withRetries } from '../providers/retry.ts';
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
  maxBytes: number;
  body?: unknown;
  signal?: AbortSignal;
}>;

class NimbleRefusal extends Error {
  readonly code: string;
  readonly status: number;
  readonly retryAfterSeconds: number | undefined;
  constructor(failure: string, response: Response) {
    super(failure);
    this.code = `http_${response.status}`;
    this.status = response.status;
    this.retryAfterSeconds = retryAfterSeconds(response.headers.get('retry-after'));
  }
}

const submitRetry = (error: unknown) => {
  if (error instanceof NimbleRefusal) return error.status === 429 ? error : null;
  return neverSent(error) ? {} : null;
};
const readRetry = (error: unknown) => {
  if (error instanceof NimbleRefusal) return freeCallRetryStatus(error.status) ? error : null;
  return bodyFailure(error) === 'connection' ? {} : null;
};

export function nimbleRequest<T>(client: NimbleClient, request: NimbleRequest<T>): Promise<T> {
  return withRetries(() => sendNimble(client, request), {
    policy: providerRetries.web_evidence,
    advise: request.body === undefined ? readRetry : submitRetry,
    signal: request.signal,
  });
}

async function sendNimble<T>(client: NimbleClient, request: NimbleRequest<T>): Promise<T> {
  const { settings, transport } = client;
  const timeout = AbortSignal.timeout(settings.web_map_request_timeout_seconds * 1000);
  const posting = request.body !== undefined;
  const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
  const response = await transport(request.url, {
    method: posting ? 'POST' : 'GET',
    headers: {
      authorization: `Bearer ${settings.nimble_api_key}`,
      accept: 'application/json',
      ...(posting ? { 'content-type': 'application/json' } : {}),
    },
    ...(posting ? { body: JSON.stringify(request.body) } : {}),
    redirect: 'error',
    signal,
  });
  if (!response.ok) {
    discardBody(response);
    throw new NimbleRefusal(request.failure, response);
  }
  return request.schema.parse(await boundedJson(response, request.maxBytes, signal));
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
