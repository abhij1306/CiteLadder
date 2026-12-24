import { z } from 'zod';
import { getLogger } from '../logging.ts';

const logger = getLogger('app.providers');

export class ProviderResponseTooLargeError extends Error {
  constructor() {
    super('Provider response exceeds byte budget');
    this.name = 'ProviderResponseTooLargeError';
  }
}

export function discardBody(response: Response | undefined) {
  response?.body?.cancel().catch(() => undefined);
}

export function bodyFailure(error: unknown, signal?: AbortSignal) {
  if (signal?.aborted || (error instanceof Error && error.name === 'TimeoutError'))
    return 'timeout';
  const unreadable =
    error instanceof SyntaxError ||
    error instanceof z.ZodError ||
    error instanceof ProviderResponseTooLargeError;
  return unreadable ? 'parse_error' : 'connection';
}

function parsedJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    throw new SyntaxError('Provider reply is not JSON');
  }
}

export function reportUnreadable(source: string, entries: { received: number; read: number }) {
  const unreadable = entries.received - entries.read;
  if (unreadable)
    logger.warning('provider_entries_unreadable', {
      source,
      unreadable,
      received: entries.received,
    });
}

export async function boundedJson(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new SyntaxError('Missing provider body');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  const abort = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener('abort', abort, { once: true });
  try {
    while (true) {
      signal?.throwIfAborted();
      const { value, done } = await reader.read();
      signal?.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new ProviderResponseTooLargeError();
      chunks.push(value);
    }
    return parsedJson(Buffer.concat(chunks).toString('utf8'));
  } finally {
    signal?.removeEventListener('abort', abort);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
