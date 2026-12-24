import type { ConnectorConfig } from '../config/agent-connectors.ts';
import { agentConnectors } from '../config/agent-connectors.ts';
import { neverSent } from '../providers/retry.ts';

export type ConnectorFetch = (url: string, init: RequestInit) => Promise<Response>;

export type ConnectorErrorCode =
  | 'connector_unauthorized'
  | 'connector_reauth'
  | 'connector_unavailable'
  | 'connector_rate_limited'
  | 'connector_forbidden'
  | 'connector_protocol'
  | 'connector_too_large'
  | 'connector_state_invalid'
  | 'connector_not_enabled'
  | 'connector_sign_in_failed'
  | 'connector_session_expired';

export class ConnectorError extends Error {
  readonly code: ConnectorErrorCode;
  readonly refused: boolean;
  constructor(code: ConnectorErrorCode, message: string = code, refused = false) {
    super(message);
    this.refused = refused;
    this.name = 'ConnectorError';
    this.code = code;
  }
}

export function connectorUrl(connector: ConnectorConfig, value: string, base?: string): URL {
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    throw new ConnectorError('connector_protocol', 'Invalid connector URL');
  }
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    (url.port !== '' && url.port !== '443') ||
    !connector.hosts.includes(url.hostname)
  )
    throw new ConnectorError('connector_protocol', 'Connector URL outside its approved hosts');
  url.hash = '';
  return url;
}

export type ConnectorRequest = Readonly<{
  connector: ConnectorConfig;
  url: string;
  method: 'GET' | 'POST' | 'DELETE';
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
}>;

export async function connectorFetch(io: ConnectorFetch, request: ConnectorRequest) {
  const url = connectorUrl(request.connector, request.url);
  const timeout = AbortSignal.timeout(agentConnectors.request_timeout_ms);
  const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
  try {
    return await io(url.href, {
      method: request.method,
      headers: request.headers,
      body: request.body,
      redirect: 'error',
      signal,
    });
  } catch (error) {
    if (request.signal?.aborted) throw error;
    throw new ConnectorError(
      'connector_unavailable',
      'The connector did not answer',
      neverSent(error),
    );
  }
}

export async function boundedText(
  response: Response,
  maxBytes = agentConnectors.max_response_bytes,
) {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of streamOf(response)) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new ConnectorError('connector_too_large');
    chunks.push(chunk);
  }
  return new TextDecoder().decode(Buffer.concat(chunks));
}

export async function* streamOf(response: Response): AsyncGenerator<Uint8Array> {
  if (!response.body) return;
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read().catch((error: unknown) => {
        if (error instanceof Error && error.name === 'AbortError') throw error;
        throw new ConnectorError('connector_unavailable', 'The connector stopped answering');
      });
      if (done) return;
      yield value;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

export function outageCode(status: number) {
  if (status === 429) return 'connector_rate_limited';
  return status >= 500 ? 'connector_unavailable' : null;
}

export async function connectorJson(io: ConnectorFetch, request: ConnectorRequest) {
  const response = await connectorFetch(io, {
    ...request,
    headers: { accept: 'application/json', ...request.headers },
  });
  const text = await boundedText(response);
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  return { status: response.status, body };
}
