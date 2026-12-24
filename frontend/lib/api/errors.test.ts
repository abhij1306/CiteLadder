import { describe, expect, it } from 'vite-plus/test';

import { ApiError, humanizeApiError, httpErrorStatus, isRefusal, isTimeoutError } from './errors';

describe('ApiError', () => {
  it('carries the envelope code / retryable classification when given', () => {
    const error = new ApiError({
      message: 'Nope',
      status: 422,
      body: '{}',
      requestId: 'req-1',
      code: 'validation_error',
      retryable: false,
      retryAfterSeconds: 60,
    });
    expect(error.code).toBe('validation_error');
    expect(error.retryable).toBe(false);
    expect(error.retryAfterSeconds).toBe(60);
    expect(error.requestId).toBe('req-1');
  });

  it('leaves code / retryable undefined for callers that send no envelope', () => {
    const error = new ApiError({ message: 'Nope', status: 404, body: '{}' });
    expect(error.code).toBeUndefined();
    expect(error.retryable).toBeUndefined();
  });
});

describe('humanizeApiError', () => {
  it('projects an ApiError with its status, code, retryable flag, and request id', () => {
    const error = new ApiError({
      message: 'no completed sync window is available',
      status: 422,
      body: '{}',
      requestId: 'req-9',
      code: 'precondition_failed',
      retryable: false,
      retryAfterSeconds: 120,
    });
    expect(humanizeApiError(error)).toEqual({
      message: 'no completed sync window is available',
      status: 422,
      code: 'precondition_failed',
      retryable: false,
      retryAfterSeconds: 120,
      requestId: 'req-9',
    });
  });

  it('never surfaces a raw JSON blob stored on the body', () => {
    const error = new ApiError({
      message: 'Bad Request',
      status: 400,
      body: '{"unexpected":[{"msg":"x"}]}',
    });
    const humanized = humanizeApiError(error);
    expect(humanized.message).toBe('Bad Request');
    expect(humanized.message).not.toContain('{');
  });

  it('falls back when the message is blank', () => {
    expect(humanizeApiError(new ApiError({ message: '  ', status: 500, body: '' })).message).toBe(
      'Something went wrong. Try again.',
    );
  });

  it('uses the Error message for non-API errors', () => {
    expect(humanizeApiError(new Error('offline')).message).toBe('offline');
    expect(humanizeApiError(new Error('  ')).message).toBe('Something went wrong. Try again.');
  });

  it('uses the fallback for non-error values', () => {
    expect(humanizeApiError(undefined).message).toBe('Something went wrong. Try again.');
    expect(humanizeApiError('nope', 'Custom fallback.').message).toBe('Custom fallback.');
  });

  it('treats a zero status as no status (network-class errors)', () => {
    const timeout = new ApiError({
      message: 'timed out',
      status: 0,
      body: '',
      requestId: 'req-t',
      code: 'request_timeout',
      retryable: true,
    });
    const humanized = humanizeApiError(timeout);
    expect(humanized.status).toBeUndefined();
    expect(humanized.retryable).toBe(true);
    expect(httpErrorStatus(timeout)).toBeUndefined();
  });
});

describe('isTimeoutError', () => {
  it('detects AbortSignal.timeout() expiries only', () => {
    expect(isTimeoutError(new DOMException('The operation timed out.', 'TimeoutError'))).toBe(true);
    expect(isTimeoutError(new DOMException('Aborted', 'AbortError'))).toBe(false);
    expect(isTimeoutError(new Error('nope'))).toBe(false);
  });
});

describe('isRefusal', () => {
  it.each([
    [403, undefined, true],
    [404, true, true],
    [409, undefined, true],
    [409, true, false],
    [429, undefined, false],
    [503, false, false],
  ])('status %s, retryable %s: %s', (status, retryable, refused) => {
    expect(isRefusal(new ApiError({ message: 'No', status, body: '', retryable }))).toBe(refused);
  });
});
