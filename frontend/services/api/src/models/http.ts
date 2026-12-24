import { setTimeout } from 'node:timers/promises';
import { retryAfterSeconds } from '@citeladder/contracts/retry-after';
import { bodyFailure, discardBody } from '../providers/response.ts';
import { jittered, neverSent } from '../providers/retry.ts';
import { stripTrailing } from '../text-order.ts';

export function providerErrorCode(status: number) {
  if (status === 429) return 'rate_limit';
  if (status === 401 || status === 403) return 'auth_failure';
  if (status === 408) return 'timeout';
  return status >= 500 ? 'server_error' : 'client_error';
}

const TRANSIENT_STATUSES = new Set([429, 500, 502, 503, 504, 521, 523, 529]);
export const transientStatus = (status: number) => TRANSIENT_STATUSES.has(status);

export const freeCallRetryStatus = (status: number) =>
  status === 408 || status === 429 || status >= 500;

export function parseEndpoint(baseUrl: string) {
  try {
    return new URL(baseUrl);
  } catch {
    throw new ModelError('not_configured');
  }
}

export function callDeadline(timeoutSeconds: number, signal?: AbortSignal) {
  return AbortSignal.any([AbortSignal.timeout(timeoutSeconds * 1000), ...(signal ? [signal] : [])]);
}

export function abortCode(signal?: AbortSignal) {
  const reason: unknown = signal?.reason;
  return reason instanceof Error && reason.name === 'TimeoutError' ? 'timeout' : 'connection';
}

export function chatCompletionsUrl(endpoint: URL) {
  const base = stripTrailing(endpoint.href, '/');
  return base.endsWith('/chat/completions') ? base : endpointUrl(base, '/chat/completions');
}

export function endpointUrl(base: string, path: string) {
  let end = base.length;
  while (end > 0 && base[end - 1] === '/') end--;
  return `${base.slice(0, end)}${path}`;
}

export class ModelError extends Error {
  readonly code: 'not_configured' | 'parse' | 'http' | 'connection' | 'timeout';
  readonly status: number | undefined;
  readonly retryAfter: string | undefined;
  readonly usage: Record<string, number | null> | undefined;
  constructor(
    code: ModelError['code'],
    status?: number,
    retryAfter?: string,
    usage?: Record<string, number | null>,
  ) {
    super(status === undefined ? `Model ${code}` : `Model returned HTTP ${status}`);
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
    this.usage = usage;
  }
}

type ModelResult = {
  content: string;
  provider_adapter: string;
  endpoint_host: string;
  requested_model: string;
  returned_model: string;
  finish_status: string;
  usage: Record<string, number | null>;
  latency_ms: number;
};
/** A schema, when given, is enforced as a structured output where the destination allows it. */
export type Complete = (
  system: string,
  user: string,
  signal?: AbortSignal,
  onText?: (content: string) => void,
  schema?: Record<string, unknown>,
) => Promise<ModelResult>;

export type Transport = {
  fetch: typeof fetch;
  sleep: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
};
export const defaultTransport: Transport = {
  fetch: globalThis.fetch,
  sleep: (milliseconds, signal) => setTimeout(milliseconds, undefined, { signal }),
};
export type RetryPolicy = {
  attempts: number;
  timeoutSeconds: number;
  baseDelaySeconds: number;
  maxDelaySeconds: number;
  retryStatus: (status: number) => boolean;
  retryConnection: boolean;
};

export function retryAfterHeader(header: string | null | undefined): string | undefined {
  const seconds = retryAfterSeconds(header);
  return seconds === undefined ? undefined : String(Math.ceil(seconds));
}

function retryDelay(response: Response | undefined, attempt: number, policy: RetryPolicy) {
  const after = retryAfterSeconds(response?.headers.get('retry-after'));
  const backoff = policy.baseDelaySeconds * 2 ** attempt;
  if (after === undefined) return jittered(Math.min(policy.maxDelaySeconds, backoff) * 1000);
  return Math.min(policy.maxDelaySeconds, Math.max(backoff, after)) * 1000;
}

const longWait = (response: Response, { maxDelaySeconds }: Pick<RetryPolicy, 'maxDelaySeconds'>) =>
  (retryAfterSeconds(response.headers.get('retry-after')) ?? 0) > maxDelaySeconds;

export const worthRepeating = (
  response: Response,
  policy: Pick<RetryPolicy, 'maxDelaySeconds' | 'retryStatus'>,
) => policy.retryStatus(response.status) && !longWait(response, policy);

function requireRetryableConnection(
  error: unknown,
  policy: RetryPolicy,
  last: boolean,
  signal?: AbortSignal,
) {
  if (error instanceof ModelError && error.code !== 'connection') throw error;
  if (signal?.aborted) throw new ModelError(abortCode(signal));
  const timedOut = error instanceof Error && error.name === 'TimeoutError';
  if (timedOut || last || !(policy.retryConnection || neverSent(error)))
    throw new ModelError(timedOut ? 'timeout' : 'connection');
}

export async function postModel(
  url: string,
  apiKey: string,
  body: unknown,
  policy: RetryPolicy,
  transport: Transport,
  signal?: AbortSignal,
): Promise<Response> {
  const external = signal ? [signal] : [];
  for (let attempt = 0; attempt < policy.attempts; attempt++) {
    let response: Response | undefined;
    try {
      response = await transport.fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.any([AbortSignal.timeout(policy.timeoutSeconds * 1000), ...external]),
      });
      if (attempt + 1 === policy.attempts || !worthRepeating(response, policy)) return response;
    } catch (error) {
      requireRetryableConnection(error, policy, attempt + 1 === policy.attempts, signal);
    }
    discardBody(response);
    await backoff(transport, retryDelay(response, attempt, policy), signal); // NOSONAR
  }
  throw new ModelError('connection');
}

async function backoff(transport: Transport, milliseconds: number, signal?: AbortSignal) {
  try {
    await transport.sleep(milliseconds, signal);
  } catch {
    throw new ModelError(abortCode(signal));
  }
}

function unreadableBody(error: unknown) {
  if (error instanceof ModelError) return error;
  const failure = bodyFailure(error);
  return new ModelError(failure === 'parse_error' ? 'parse' : failure);
}

export async function readChatStream<T extends { error?: unknown }>(
  response: Response,
  reader: {
    parse: (data: unknown) => T;
    chunk: (chunk: T) => void;
    received?: () => void;
    finished: () => boolean;
  },
) {
  if (!response.body) throw new ModelError('parse');
  let ended = false;
  const line = (raw: string) => {
    const data = raw.startsWith('data:') ? raw.slice(5).trim() : '';
    if (data === '[DONE]') ended = true;
    if (!data || data === '[DONE]') return;
    let chunk;
    try {
      chunk = reader.parse(JSON.parse(data));
    } catch {
      throw new ModelError('parse');
    }
    if (chunk.error) throw new ModelError('connection');
    reader.chunk(chunk);
  };
  let buffer = '';
  try {
    for await (const value of response.body.pipeThrough(new TextDecoderStream())) {
      const lines = (buffer + value).split('\n');
      buffer = lines.pop() ?? '';
      for (const raw of lines) line(raw.trim());
      reader.received?.();
    }
  } catch (error) {
    throw unreadableBody(error);
  }
  line(buffer.trim());
  if (!ended && !reader.finished()) throw new ModelError('connection');
}

export async function modelJson(response: Response): Promise<unknown> {
  if (!response.ok) {
    throw new ModelError(
      'http',
      response.status,
      retryAfterHeader(response.headers.get('retry-after')),
    );
  }
  try {
    return await response.json();
  } catch (error) {
    throw unreadableBody(error);
  }
}
