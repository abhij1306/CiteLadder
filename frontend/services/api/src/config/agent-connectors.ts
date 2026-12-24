import { z } from 'zod';
import value from './agent-connectors.json' with { type: 'json' };
import { ConfigError } from './config-error.ts';
import { settingSpecSchema } from './settings.ts';

const positive = z.int().positive();
const registration = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('dynamic') }),
  z.strictObject({
    kind: z.literal('static'),
    client_id: settingSpecSchema,
    client_secret: settingSpecSchema,
  }),
]);
const connector = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9]{1,15}$/u),
  name: z.string().trim().min(1).max(40),
  server_url: z.url({ protocol: /^https$/u }),
  hosts: z.array(z.string().regex(/^[a-z0-9.-]+$/u)).min(1),
  registration,
  token_types: z
    .array(z.string().regex(/^[a-z]+$/u))
    .min(1)
    .default(['bearer']),
  scopes: z
    .array(z.string().regex(/^[\x21\x23-\x5b\x5d-\x7e]+$/u))
    .min(1)
    .optional(),
  only_tools: z.array(z.string().min(1)).min(1).optional(),
  authorize_params: z.record(z.string().regex(/^[a-z_]+$/u), z.string().min(1)).optional(),
});

const schema = z.strictObject({
  client_name: z.string().min(1),
  protocol_version: z.string().min(1),
  callback_path: z.string().startsWith('/api/v1/'),
  landing_path: z.string().startsWith('/'),
  transaction_cookie: z.string().regex(/^[a-z_]+$/u),
  transaction_cookie_path: z.string().startsWith('/api/v1/'),
  state_ttl_seconds: positive,
  request_timeout_ms: positive,
  max_response_bytes: positive,
  tool_list_ttl_seconds: positive,
  tool_list_wait_ms: positive,
  approved_tool_list_wait_ms: positive,
  close_timeout_ms: positive,
  tool_list_max_pages: positive,
  max_tools_per_connector: positive,
  tool_description_max_chars: positive,
  tool_title_max_chars: positive,
  token_refresh_skew_seconds: positive,
  token_refresh_claim_seconds: positive,
  token_refresh_wait_ms: positive,
  token_refresh_poll_ms: positive,
  connectors: z.array(connector).min(1),
});

export type ConnectorConfig = z.infer<typeof connector>;

function loadConnectors(input: unknown) {
  const result = schema.safeParse(input);
  if (!result.success)
    throw new ConfigError('Invalid Agent connector configuration: ' + result.error.message);
  const ids = new Set(result.data.connectors.map((entry) => entry.id));
  if (ids.size !== result.data.connectors.length)
    throw new ConfigError('Agent connector ids must be unique');
  for (const entry of result.data.connectors)
    if (!entry.hosts.includes(new URL(entry.server_url).hostname))
      throw new ConfigError(`Agent connector ${entry.id} must list its server host`);
  if (result.data.token_refresh_claim_seconds * 1000 <= result.data.request_timeout_ms)
    throw new ConfigError('Connector refresh claim must outlive the request timeout');
  return result.data;
}

export const agentConnectors = loadConnectors(value);

export function connectorById(id: string): ConnectorConfig | undefined {
  return agentConnectors.connectors.find((entry) => entry.id === id);
}
