/**
 * The unified API error envelope.
 *
 * Every 4xx/5xx body is
 * `{error: {code, message, request_id, retryable, details?}}`. Config owns status defaults
 * and retry classification; contracts owns the machine-code vocabulary.
 */
import { asApiErrorCode, type ApiErrorCode } from '@citeladder/contracts/error-codes';
import type { Context, ErrorHandler, NotFoundHandler } from 'hono';
import { HTTPException } from 'hono/http-exception';
import type { ContentfulStatusCode } from 'hono/utils/http-status';

import { policy } from './config.ts';
import { databaseInterruption, interactiveCapacity } from './config/execution.ts';
import { isPoolExhausted, isTransientDatabaseError } from './db/errors.ts';
import { failureFacts, getLogger } from './logging.ts';

const logger = getLogger('api.errors');

const INTERNAL_ERROR_MESSAGE = 'An unexpected error occurred';
const INTERNAL_ERROR_CODE = asApiErrorCode(policy.errors.internal_error_code);

export type ErrorEnvelope = {
  error: {
    code: ApiErrorCode;
    message: string;
    request_id: string;
    retryable: boolean;
    details?: Record<string, unknown>;
  };
};

function isRetryableStatus(status: number): boolean {
  return policy.errors.retryable_statuses.includes(status) || (status >= 500 && status <= 599);
}

function defaultCode(status: number): ApiErrorCode {
  const codes: Record<string, string> = policy.errors.status_default_code;
  return asApiErrorCode(codes[String(status)] ?? policy.errors.fallback_code);
}

function errorEnvelope(input: {
  code: ApiErrorCode;
  message: string;
  requestId: string;
  retryable: boolean;
  details?: Record<string, unknown> | null;
}): ErrorEnvelope {
  const error: ErrorEnvelope['error'] = {
    code: input.code,
    message: input.message,
    request_id: input.requestId,
    retryable: input.retryable,
  };
  if (input.details != null) error.details = input.details;
  return { error };
}

export function errorOf(thrown: unknown): Error {
  return thrown instanceof Error ? thrown : new Error(String(thrown));
}

export class ApiError extends Error {
  readonly status: ContentfulStatusCode;
  readonly code: ApiErrorCode;
  readonly details?: Record<string, unknown>;
  readonly retryable?: boolean;
  readonly headers?: Record<string, string>;

  constructor(
    status: ContentfulStatusCode,
    message: string,
    options: {
      code?: ApiErrorCode;
      details?: Record<string, unknown>;
      retryable?: boolean;
      headers?: Record<string, string>;
    } = {},
  ) {
    super(message);
    this.status = status;
    this.code = options.code ?? defaultCode(status);
    this.details = options.details;
    this.retryable = options.retryable;
    this.headers = options.headers;
  }

  isRetryable(): boolean {
    return this.retryable ?? isRetryableStatus(this.status);
  }
}

export function notFound(resource: string): ApiError {
  return new ApiError(404, `${resource} not found`);
}

export function conflict(code: ApiErrorCode, message: string): never {
  throw new ApiError(409, message, { code });
}

function requestIdOf(c: Context): string {
  return (c.get('requestId') as string | undefined) ?? '';
}

function statusPhrase(response: Response): string {
  return response.statusText || 'Error';
}

const DATABASE_BUSY = 'The server is busy right now. Try again in a few seconds.';
const SAVE_UNCONFIRMED =
  'The server is busy right now, so your change may not have been saved. Check it, then try again.';

function databaseUnavailable(error: unknown, c: Context) {
  const exhausted = isPoolExhausted(error);
  logger.warning(exhausted ? 'database_pool_exhausted' : 'database_unavailable', {
    method: c.req.method,
    path: c.req.path,
    request_id: requestIdOf(c),
    ...failureFacts(error),
  });
  const { retryAfterSeconds } = exhausted ? interactiveCapacity : databaseInterruption;
  const reads = c.req.method === 'GET' || c.req.method === 'HEAD';
  return new ApiError(503, reads ? DATABASE_BUSY : SAVE_UNCONFIRMED, {
    headers: { 'retry-after': String(retryAfterSeconds) },
  });
}

export const onError: ErrorHandler = (thrown, c) => {
  const requestId = requestIdOf(c);
  const error = isTransientDatabaseError(thrown) ? databaseUnavailable(thrown, c) : thrown;
  if (error instanceof ApiError) {
    return c.json(
      errorEnvelope({
        code: error.code,
        message: error.message,
        requestId,
        retryable: error.isRetryable(),
        details: error.details,
      }),
      error.status,
      error.headers,
    );
  }
  if (error instanceof HTTPException) {
    const status = error.status;
    const message = error.message || statusPhrase(error.getResponse());
    return c.json(
      errorEnvelope({
        code: defaultCode(status),
        message,
        requestId,
        retryable: isRetryableStatus(status),
      }),
      status,
    );
  }
  logger.exception('unhandled_api_exception', error, {
    method: c.req.method,
    path: c.req.path,
    request_id: requestId,
  });
  return c.json(
    errorEnvelope({
      code: INTERNAL_ERROR_CODE,
      message: INTERNAL_ERROR_MESSAGE,
      requestId,
      retryable: isRetryableStatus(500),
    }),
    500,
  );
};

export const onNotFound: NotFoundHandler = (c) =>
  c.json(
    errorEnvelope({
      code: defaultCode(404),
      message: 'Not Found',
      requestId: requestIdOf(c),
      retryable: false,
    }),
    404,
  );
