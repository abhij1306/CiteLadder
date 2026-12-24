import { z } from 'zod';
import value from './web-map.json' with { type: 'json' };
import { ConfigError } from './config-error.ts';
import { settingSpecSchema } from './settings.ts';

const schema = z.strictObject({
  provider: z.literal('nimble'),
  provider_version: z.string().min(1),
  endpoint: z.url({ protocol: /^https$/u }),
  max_response_bytes: z.int().positive(),
  domain_filter: z.enum(['domain', 'subdomain', 'all']),
  extract: z.strictObject({
    provider_version: z.string().min(1),
    batch_endpoint: z.url({ protocol: /^https$/u }),
    batches_endpoint: z.url({ protocol: /^https$/u }),
    tasks_endpoint: z.url({ protocol: /^https$/u }),
    driver: z.literal('auto'),
    formats: z.tuple([z.literal('html'), z.literal('headers')]),
    max_urls: z.int().min(1).max(1000),
    result_concurrency: z.int().min(1).max(32),
    control_max_bytes: z.int().positive(),
    envelope_ratio: z.number().min(1),
    retained_max_bytes: z.int().positive(),
  }),
  settings: z.strictObject({
    nimble_api_key: settingSpecSchema,
    web_map_limit: settingSpecSchema,
    web_map_request_timeout_seconds: settingSpecSchema,
    web_extract_poll_seconds: settingSpecSchema,
    web_extract_timeout_seconds: settingSpecSchema,
  }),
});

function loadWebMap(raw: unknown) {
  const result = schema.safeParse(raw);
  if (!result.success)
    throw new ConfigError('Invalid web map configuration: ' + result.error.message);
  return { ...result.data, settings: value.settings };
}
export const webMap = loadWebMap(value);
