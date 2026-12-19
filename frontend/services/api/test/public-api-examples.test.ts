import { Hono } from 'hono';
import { expect, it } from 'vitest';

import { ApiError, onError } from '../src/errors.ts';
import { ROUTE_CONTRACTS } from '../src/openapi/routes.ts';
import { exampleOf } from '../src/public-api/example.ts';
import { publicApiDocument } from '../src/public-api/openapi.ts';

const components = {
  Page: {
    type: 'object',
    required: ['id', 'label'],
    properties: {
      id: { type: 'string', format: 'uuid' },
      label: { type: 'string' },
      site_url: { type: 'string' },
      error_message: { anyOf: [{ type: 'string' }, { type: 'null' }] },
      rate: { anyOf: [{ type: 'number' }, { type: 'null' }] },
      count: { $ref: '#/components/schemas/MaybeCount' },
    },
  },
  MaybeCount: { type: ['integer', 'null'] },
};

it('shows a response with unknown values as null and a request with only what it must send', () => {
  const schema = { $ref: '#/components/schemas/Page' };
  expect(exampleOf(schema, { components, io: 'output' })).toEqual({
    id: '00000000-0000-4000-8000-000000000001',
    label: 'Example label',
    site_url: 'https://example.com/page',
    error_message: null,
    rate: null,
    count: null,
  });
  expect(exampleOf(schema, { components, io: 'input' })).toEqual({
    id: '00000000-0000-4000-8000-000000000001',
    label: 'Example label',
  });
});

it('describes every public operation with an id, a summary, a description and its responses', () => {
  const document = publicApiDocument(ROUTE_CONTRACTS);
  const operations = Object.values(document.paths).flatMap((item) => Object.values(item));
  expect(operations.length).toBeGreaterThan(50);
  for (const operation of operations) {
    expect(operation.summary.length).toBeGreaterThan(0);
    expect(operation.description.length).toBeGreaterThan(0);
  }
  const ids = operations.map((operation) => operation.operationId);
  expect(new Set(ids).size).toBe(ids.length);
  const launch = document.paths['/v1/projects/{project_id}/audits']?.post;
  expect(launch?.operationId).toBe('launchAnAudit');
  expect(launch?.responses).toMatchObject({
    201: { headers: { RateLimit: { $ref: '#/components/headers/RateLimit' } } },
    401: { $ref: '#/components/responses/Unauthorized' },
    404: { $ref: '#/components/responses/NotFound' },
    409: { $ref: '#/components/responses/Conflict' },
    422: { $ref: '#/components/responses/ValidationError' },
    415: { $ref: '#/components/responses/UnsupportedMediaType' },
    429: { $ref: '#/components/responses/RateLimited' },
  });
  const list = document.paths['/v1/projects']?.get;
  const answers = document.paths['/v1/projects/{project_id}/visibility/answers']?.get;
  expect(Object.keys(answers?.responses ?? {})).not.toContain('400');
  expect(Object.keys(list?.responses ?? {})).toEqual([
    '200',
    '400',
    '401',
    '403',
    '422',
    '429',
    'default',
  ]);
  expect(launch?.requestBody?.content['application/json']?.example).toEqual({
    prompt_set_id: '00000000-0000-4000-8000-000000000001',
    engines: ['chatgpt'],
    max_attempts: 12,
  });
});

it('documents the error body the API answers with and resolves every component it points at', async () => {
  const app = new Hono();
  app.onError(onError);
  app.get('/', () => {
    throw new ApiError(429, 'Too many requests');
  });
  const { error } = (await (await app.request('/')).json()) as { error: Record<string, unknown> };
  const document = publicApiDocument(ROUTE_CONTRACTS);
  expect(error.code).toBe('rate_limited');
  expect(document.components.schemas.Error).toMatchObject({
    properties: { error: { required: Object.keys(error) } },
  });
  expect(document.components.responses.RateLimited).toMatchObject({
    headers: { 'Retry-After': { $ref: '#/components/headers/Retry-After' } },
    content: {
      'application/json': {
        schema: { $ref: '#/components/schemas/Error' },
        examples: {
          rate_limited: {
            value: {
              error: { code: error.code, message: error.message, retryable: error.retryable },
            },
          },
        },
      },
    },
  });
  const components: Record<string, Record<string, unknown>> = document.components;
  const refs = [
    ...JSON.stringify(document).matchAll(/"#\/components\/(responses|headers)\/([^"]+)"/g),
  ];
  expect(refs.length).toBeGreaterThan(500);
  expect(refs.filter(([, kind = '', name = '']) => !(name in (components[kind] ?? {})))).toEqual(
    [],
  );
});
