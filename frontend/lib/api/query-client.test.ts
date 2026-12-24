import { describe, expect, it, vi } from 'vite-plus/test';

import { ApiError } from './errors';
import {
  createAppQueryClient,
  retainPreviousDataForScope,
  retainSameShapeData,
  queryRetryDelay,
  shouldRetryQuery,
  warmQuery,
} from './query-client';

describe('queryRetryDelay', () => {
  const busy = (retryAfterSeconds?: number) =>
    new ApiError({ message: 'busy', status: 503, body: '', retryAfterSeconds });
  it('spreads repeats across the wait the server asked for, up to five seconds', () => {
    const random = vi.spyOn(Math, 'random');
    random.mockReturnValue(0);
    expect(queryRetryDelay(0, busy(4))).toBe(2000);
    random.mockReturnValue(1);
    expect(queryRetryDelay(0, busy(4))).toBe(4000);
    expect(queryRetryDelay(0, busy(15))).toBe(5000);
    expect(queryRetryDelay(0, busy())).toBe(500);
    random.mockRestore();
  });
});

describe('shouldRetryQuery', () => {
  it('retries network / unknown errors up to the cap', () => {
    expect(shouldRetryQuery(0, new Error('offline'))).toBe(true);
    expect(shouldRetryQuery(1, new Error('offline'))).toBe(true);
    expect(shouldRetryQuery(2, new Error('offline'))).toBe(false);
  });

  it('retries 408 / 429 / 5xx once, so a server error surfaces quickly', () => {
    for (const status of [408, 429, 500, 503]) {
      expect(shouldRetryQuery(0, new ApiError({ message: 'down', status, body: '' }))).toBe(true);
      expect(shouldRetryQuery(1, new ApiError({ message: 'down', status, body: '' }))).toBe(false);
    }
  });

  it('does not retry ordinary 4xx', () => {
    expect(shouldRetryQuery(0, new ApiError({ message: 'bad', status: 400, body: '' }))).toBe(
      false,
    );
    expect(shouldRetryQuery(0, new ApiError({ message: 'unauth', status: 401, body: '' }))).toBe(
      false,
    );
    expect(shouldRetryQuery(0, new ApiError({ message: 'forbidden', status: 403, body: '' }))).toBe(
      false,
    );
    expect(shouldRetryQuery(0, new ApiError({ message: 'missing', status: 404, body: '' }))).toBe(
      false,
    );
  });

  it('never retries aborts', () => {
    expect(shouldRetryQuery(0, new DOMException('Aborted', 'AbortError'))).toBe(false);
  });

  it('never retries the client timeout, since a retry re-runs the statement that just timed out', () => {
    const timeout = new ApiError({
      message: 'timed out',
      status: 0,
      body: '',
      requestId: 'req-t',
      code: 'request_timeout',
      retryable: true,
    });
    expect(shouldRetryQuery(0, timeout)).toBe(false);
  });

  it('honors an explicit retryable classification over the status heuristic', () => {
    expect(
      shouldRetryQuery(
        0,
        new ApiError({ message: 'down', status: 503, body: '', retryable: false }),
      ),
    ).toBe(false);
    expect(
      shouldRetryQuery(
        0,
        new ApiError({ message: 'busy', status: 400, body: '', retryable: true }),
      ),
    ).toBe(true);
  });
});

describe('retainPreviousDataForScope', () => {
  const previousData = { project_id: 'project-a', total: 7 };

  it('retains data for filter changes within the same owner scope', () => {
    expect(
      retainPreviousDataForScope('project-a', previousData, {
        queryKey: ['traffic', 'dashboard', 'project-a', { granularity: 'day' }],
      }),
    ).toBe(previousData);
  });

  it('drops data when the active owner scope changes', () => {
    expect(
      retainPreviousDataForScope('project-b', previousData, {
        queryKey: ['traffic', 'dashboard', 'project-a', { granularity: 'day' }],
      }),
    ).toBeUndefined();
  });

  it('finds the scope in keys that put the workspace before the project', () => {
    const key = ['ai-traffic', 'workspace-1', 'project-a', 'crawlers', { cursor: 'c2' }];
    expect(retainPreviousDataForScope('project-a', previousData, { queryKey: key })).toBe(
      previousData,
    );
    expect(
      retainPreviousDataForScope('project-b', previousData, { queryKey: key }),
    ).toBeUndefined();
  });
});

describe('retainSameShapeData', () => {
  const domains = { items: [{ key: 'harborandpine.com' }] };
  const domainKey = [
    'visibility',
    'sources',
    'w1',
    'project-a',
    { dimension: 'domain', limit: 10 },
  ];

  it('keeps rows across a page or filter change and drops them when the row shape changes', () => {
    const shape = (dimension: string) => ({ scopeId: 'project-a', shape: { dimension } });
    expect(retainSameShapeData(shape('domain'), domains, { queryKey: domainKey })).toBe(domains);
    expect(retainSameShapeData(shape('url'), domains, { queryKey: domainKey })).toBeUndefined();
    expect(
      retainSameShapeData({ scopeId: 'project-b', shape: { dimension: 'domain' } }, domains, {
        queryKey: domainKey,
      }),
    ).toBeUndefined();
  });
});

describe('warmQuery', () => {
  const KEY = ['visibility', 'trends', 'project-a'] as const;

  it('warms a key nothing has fetched yet', async () => {
    const queryFn = vi.fn(async () => ({ ok: true }));
    const app = createAppQueryClient();

    warmQuery(app, { queryKey: KEY, queryFn });

    await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(1));
  });

  it('leaves an already-failed key untouched so a settled error cannot flicker', async () => {
    const queryFn = vi.fn(async () => {
      throw new ApiError({ message: 'gone', status: 404, body: '' });
    });
    const app = createAppQueryClient();
    await app.fetchQuery({ queryKey: KEY, queryFn }).catch(() => undefined);
    const query = app.getQueryCache().find({ queryKey: KEY });
    expect(query?.state.status).toBe('error');
    const callsAfterFailure = queryFn.mock.calls.length;

    warmQuery(app, { queryKey: KEY, queryFn });
    await Promise.resolve();

    expect(queryFn.mock.calls).toHaveLength(callsAfterFailure);
    expect(query?.state.status).toBe('error');
  });
});
