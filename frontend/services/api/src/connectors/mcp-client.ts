import { z } from 'zod';
import type { ConnectorConfig } from '../config/agent-connectors.ts';
import { agentConnectors } from '../config/agent-connectors.ts';
import {
  boundedText,
  connectorFetch,
  ConnectorError,
  streamOf,
  type ConnectorErrorCode,
  type ConnectorFetch,
} from './http.ts';

const rpcResponse = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.number(), z.string()]),
  result: z.unknown().optional(),
  error: z.object({ code: z.number(), message: z.string() }).optional(),
});
type RpcResponse = z.infer<typeof rpcResponse>;

const REFUSALS = new Map<number, ConnectorErrorCode>([
  [401, 'connector_unauthorized'],
  [403, 'connector_forbidden'],
  [429, 'connector_rate_limited'],
]);
const REFUSED_CALL_CODES = new Set([-32700, -32600, -32601, -32602]);

export class McpRpcError extends Error {
  readonly rpcCode: number;
  readonly refused: boolean;
  constructor(rpcCode: number, message: string) {
    super(message);
    this.name = 'McpRpcError';
    this.rpcCode = rpcCode;
    this.refused = REFUSED_CALL_CODES.has(rpcCode);
  }
}

function parseMessage(raw: string, id: number): RpcResponse | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = rpcResponse.safeParse(value);
  return parsed.success && parsed.data.id === id ? parsed.data : null;
}

function eventData(event: string) {
  return event
    .split(/\r\n|\r|\n/u)
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).trimStart())
    .join('\n');
}

async function readEventStream(response: Response, id: number, maxBytes: number) {
  const decoder = new TextDecoder();
  let buffer = '';
  let size = 0;
  for await (const chunk of streamOf(response)) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new ConnectorError('connector_too_large');
    buffer += decoder.decode(chunk, { stream: true });
    const events = buffer.split(/\r\n\r\n|\n\n|\r\r/u);
    buffer = events.pop() ?? '';
    for (const event of events) {
      const message = parseMessage(eventData(event), id);
      if (message) return message;
    }
  }
  return parseMessage(eventData(buffer), id);
}

export type SessionOptions = Readonly<{
  io: ConnectorFetch;
  connector: ConnectorConfig;
  token: string;
  signal?: AbortSignal;
}>;

export class McpSession {
  readonly #options: SessionOptions;
  #sessionId: string | null = null;
  #protocol: string | null = null;
  #next = 0;
  private constructor(options: SessionOptions) {
    this.#options = options;
  }
  static async open(options: SessionOptions) {
    const session = new McpSession(options);
    try {
      await session.#initialize();
    } catch (error) {
      await session.close();
      throw error;
    }
    return session;
  }
  async #initialize() {
    const result = z.object({ protocolVersion: z.string() }).safeParse(
      await this.request('initialize', {
        protocolVersion: agentConnectors.protocol_version,
        capabilities: {},
        clientInfo: { name: agentConnectors.client_name, version: '1' },
      }),
    );
    if (!result.success) throw new ConnectorError('connector_protocol', 'Invalid MCP initialize');
    this.#protocol = result.data.protocolVersion;
    const ack = await this.#post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    await ack.body?.cancel().catch(() => undefined);
  }
  #headers() {
    return {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      authorization: `Bearer ${this.#options.token}`,
      ...(this.#sessionId ? { 'mcp-session-id': this.#sessionId } : {}),
      ...(this.#protocol ? { 'mcp-protocol-version': this.#protocol } : {}),
    };
  }
  async #post(message: Record<string, unknown>, signal = this.#options.signal) {
    const { io, connector } = this.#options;
    const response = await connectorFetch(io, {
      connector,
      url: connector.server_url,
      method: 'POST',
      headers: this.#headers(),
      body: JSON.stringify(message),
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      const { status } = response;
      const code =
        status === 404 && this.#sessionId ? 'connector_session_expired' : REFUSALS.get(status);
      throw new ConnectorError(
        code ?? 'connector_unavailable',
        `MCP server answered ${status}`,
        status < 500 && status !== 408,
      );
    }
    this.#sessionId ??= response.headers.get('mcp-session-id');
    return response;
  }
  async request(
    method: string,
    params: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const id = ++this.#next;
    const response = await this.#post({ jsonrpc: '2.0', id, method, params }, signal);
    const type = (response.headers.get('content-type') ?? '').toLowerCase();
    const max = agentConnectors.max_response_bytes;
    const message = type.includes('text/event-stream')
      ? await readEventStream(response, id, max)
      : parseMessage(await boundedText(response, max), id);
    if (!message) throw new ConnectorError('connector_protocol', 'No MCP response');
    if (message.error) throw new McpRpcError(message.error.code, message.error.message);
    return message.result;
  }
  async close() {
    if (!this.#sessionId) return;
    const { io, connector } = this.#options;
    await connectorFetch(io, {
      connector,
      url: connector.server_url,
      method: 'DELETE',
      headers: this.#headers(),
      signal: AbortSignal.timeout(agentConnectors.close_timeout_ms),
    })
      .then((response) => response.body?.cancel())
      .catch(() => undefined);
  }
}
