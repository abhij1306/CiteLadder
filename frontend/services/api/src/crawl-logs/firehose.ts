import { z } from 'zod';
import type { Selectable } from 'kysely';
import type { Database } from '../db/database.ts';
import type { CrawlLogSources } from '../generated/db-schema.ts';
import { ApiError } from '../errors.ts';
import { crawlLogs } from '../config/crawl-logs.ts';
import { getLogger } from '../logging.ts';
import { authorizeToken } from './sources.ts';
import {
  answeredReceipt,
  batchInTurn,
  batchQuota,
  decodedBody,
  diagnosticReceipt,
  ingest,
} from './ingest.ts';
import { markStalled } from './stall.ts';
import { base64Text } from './base64-text.ts';

const logger = getLogger('api.crawl_logs.firehose');
const MAX_RECORDS = 10_000;
const MAX_RECORD_BYTES = 1_024_000;
const envelopeSchema = z.object({
  requestId: z.string().min(1).max(200),
  timestamp: z.number(),
  records: z
    .array(z.object({ data: z.string() }))
    .min(1)
    .max(MAX_RECORDS),
});

export type FirehoseHeaders = {
  requestId: string | undefined;
  accessKey: string | undefined;
  encoding: string | undefined;
};

function reply(status: number, requestId: string, errorMessage?: string): Response {
  const body = JSON.stringify({
    requestId,
    timestamp: Date.now(),
    ...(errorMessage ? { errorMessage } : {}),
  });
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'application/json',
      'Content-Length': String(Buffer.byteLength(body)),
      'Cache-Control': 'no-store',
    },
  });
}

function recordLines(data: string): string[] | null {
  const text = base64Text(data, MAX_RECORD_BYTES);
  return text === null ? null : text.split(/\r?\n/u).filter((line) => line.trim());
}

function envelope(text: string, requestId: string) {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new ApiError(400, 'The body is not a Firehose JSON request');
  }
  const parsed = envelopeSchema.safeParse(value);
  if (!parsed.success) throw new ApiError(400, 'The body is not a Firehose JSON request');
  if (parsed.data.requestId !== requestId)
    throw new ApiError(400, 'Body requestId does not match X-Amz-Firehose-Request-Id');
  const lines: string[] = [];
  let rejected = 0;
  for (const record of parsed.data.records) {
    const decoded = recordLines(record.data);
    if (decoded) for (const line of decoded) lines.push(line);
    else rejected += 1;
  }
  return { lines, rejected };
}

const chunkKey = (requestId: string, index: number) => `firehose:${requestId}:${index}`;

async function admit(
  db: Database,
  source: Selectable<CrawlLogSources>,
  requestId: string,
  { lines, rejected }: { lines: string[]; rejected: number },
  now: Date,
  receivedBytes: number,
) {
  const size = crawlLogs.max_lines_per_batch;
  const chunks = Math.max(1, Math.ceil(lines.length / size));
  for (let index = chunks - 1; index >= 0; index -= 1) {
    const key = chunkKey(requestId, index);
    if (index > 0) await batchQuota(db, source, now, key); // NOSONAR
    const chunk = Buffer.from(lines.slice(index * size, (index + 1) * size).join('\n'));
    const options = {
      key,
      now,
      tokenHash: source.token_hash!,
      quotaChecked: true,
      accessChecked: true,
      rejectedRecords: index === 0 ? rejected : 0,
      receivedBytes: index === 0 ? receivedBytes : 0,
    };
    await ingest(db, source, chunk, options); // NOSONAR
  }
}

function statusFor(error: ApiError): number {
  if ([401, 409, 413, 429].includes(error.status)) return error.status;
  if ([400, 415, 422].includes(error.status)) return 400;
  return 500;
}

export async function firehoseDelivery(
  db: Database,
  sourceId: string,
  headers: FirehoseHeaders,
  request: Request,
): Promise<Response> {
  const requestId = headers.requestId?.trim() ?? '';
  const now = new Date();
  let source: Selectable<CrawlLogSources> | undefined;
  try {
    if (!requestId || requestId.length > 200)
      throw new ApiError(400, 'X-Amz-Firehose-Request-Id is required');
    source = await authorizeToken(db, sourceId, `Bearer ${headers.accessKey ?? ''}`);
    if (source.setup !== 'aws_firehose')
      throw new ApiError(409, 'This source is not an Amazon Firehose source');
    const stored = await batchQuota(db, source, now, chunkKey(requestId, 0));
    if (stored) {
      answeredReceipt(stored);
      return reply(200, requestId);
    }
    const admitted = source;
    await batchInTurn(source.workspace_id, request, (raw) => {
      const body = decodedBody(raw, headers.encoding);
      const bytes = Buffer.byteLength(body);
      return admit(db, admitted, requestId, envelope(body, requestId), now, bytes);
    });
    return reply(200, requestId);
  } catch (error) {
    if (!(error instanceof ApiError)) {
      logger.exception('crawl_logs.firehose_failed', error, {
        source_id: sourceId,
        request_id: requestId,
      });
      return reply(500, requestId, 'Unexpected error; Firehose will retry');
    }
    if (error.status === 413 && source) {
      await diagnosticReceipt(db, source, 'oversize', now);
      await markStalled(db, source, 'oversize', now);
    }
    return reply(statusFor(error), requestId, error.message);
  }
}
