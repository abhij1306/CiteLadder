import { z } from 'zod';
import type { ConnectorConfig } from '../config/agent-connectors.ts';
import {
  connectorJson,
  connectorUrl,
  ConnectorError,
  outageCode,
  type ConnectorFetch,
} from './http.ts';

const resourceMetadata = z.object({
  resource: z.string(),
  authorization_servers: z.array(z.string()).min(1),
});
const serverMetadata = z.object({
  issuer: z.string(),
  authorization_endpoint: z.string(),
  token_endpoint: z.string(),
  registration_endpoint: z.string().optional(),
  revocation_endpoint: z.string().optional(),
  code_challenge_methods_supported: z.array(z.string()).optional(),
});

export type Authorization = Readonly<{
  issuer: string;
  resource: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string | null;
  revocationEndpoint: string | null;
}>;

const identity = (value: string) => value.replace(/\/$/u, '');

function wellKnown(base: URL, names: readonly string[]) {
  const path = base.pathname.replace(/\/$/u, '');
  return names.flatMap((name) =>
    path
      ? [`${base.origin}/.well-known/${name}${path}`, `${base.origin}/.well-known/${name}`]
      : [`${base.origin}/.well-known/${name}`],
  );
}

async function firstDocument<T>(
  io: ConnectorFetch,
  connector: ConnectorConfig,
  { urls, schema }: { urls: readonly string[]; schema: z.ZodType<T> },
): Promise<T> {
  for (const url of urls) {
    const { status, body } = await connectorJson(io, { connector, url, method: 'GET' }); // NOSONAR
    const outage = outageCode(status);
    if (outage) throw new ConnectorError(outage, `Connector metadata answered ${status}`);
    const parsed = schema.safeParse(body);
    if (status === 200 && parsed.success) return parsed.data;
  }
  throw new ConnectorError('connector_protocol', 'The connector publishes no OAuth metadata');
}

export async function discoverAuthorization(
  io: ConnectorFetch,
  connector: ConnectorConfig,
): Promise<Authorization> {
  const server = new URL(connector.server_url);
  const resource = await firstDocument(io, connector, {
    urls: wellKnown(server, ['oauth-protected-resource']),
    schema: resourceMetadata,
  });
  const resourceId = connectorUrl(connector, resource.resource).href;
  if (![server.href, server.origin].map(identity).includes(identity(resourceId)))
    throw new ConnectorError(
      'connector_protocol',
      'Protected resource metadata names another resource',
    );
  const issuerId = resource.authorization_servers[0] ?? '';
  const issuer = connectorUrl(connector, issuerId);
  const metadata = await firstDocument(io, connector, {
    urls: wellKnown(issuer, ['oauth-authorization-server', 'openid-configuration']),
    schema: serverMetadata,
  });
  if (identity(metadata.issuer) !== identity(issuerId))
    throw new ConnectorError(
      'connector_protocol',
      'Authorization server metadata names another issuer',
    );
  if (!metadata.code_challenge_methods_supported?.includes('S256'))
    throw new ConnectorError('connector_protocol', 'The connector does not support PKCE S256');
  const endpoint = (value: string) => connectorUrl(connector, value).href;
  return {
    issuer: metadata.issuer,
    resource: resourceId,
    authorizationEndpoint: endpoint(metadata.authorization_endpoint),
    tokenEndpoint: endpoint(metadata.token_endpoint),
    registrationEndpoint: metadata.registration_endpoint
      ? endpoint(metadata.registration_endpoint)
      : null,
    revocationEndpoint: metadata.revocation_endpoint
      ? endpoint(metadata.revocation_endpoint)
      : null,
  };
}
