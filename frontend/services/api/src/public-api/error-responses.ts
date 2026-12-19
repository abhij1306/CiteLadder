import type { ErrorEnvelope } from '../errors.ts';
import type { JsonSchema } from '../openapi/document.ts';
import { RATE_LIMIT_POLICY } from './rate-limit.ts';

type Shape = {
  method: string;
  path: string;
  parameters: readonly { name: string; in: string }[];
  hasBody: boolean;
};

type Example = Pick<ErrorEnvelope['error'], 'code' | 'message' | 'retryable'>;

type Documented = {
  name: string;
  applies: (operation: Shape) => boolean;
  description: string;
  examples: Record<string, Example>;
};

const REQUEST_ID = 'd60bc3dc09ed4ad4';
const CURSOR_REFUSED_AS_VALIDATION = ['/visibility/', '/ai-traffic/', '/search-intelligence/'];
const ref = (path: string) => ({ $ref: `#/components/${path}` });
const always = () => true;
const refusesCursorAsValidation = (path: string) =>
  path.endsWith('/answers') || CURSOR_REFUSED_AS_VALIDATION.some((group) => path.includes(group));
const takesCursor = ({ parameters }: Shape) =>
  parameters.some(({ name, in: location }) => name === 'cursor' && location === 'query');

const ERRORS = {
  '400': {
    name: 'InvalidCursor',
    applies: (operation) => takesCursor(operation) && !refusesCursorAsValidation(operation.path),
    description: 'The cursor came from another endpoint or other filters, or its record is gone.',
    examples: {
      invalid_cursor: { code: 'invalid_cursor', message: 'Invalid cursor', retryable: false },
    },
  },
  '401': {
    name: 'Unauthorized',
    applies: always,
    description: 'The API key is missing, revoked or expired.',
    examples: {
      invalid_api_key: {
        code: 'invalid_api_key',
        message: 'A valid API key is required',
        retryable: false,
      },
    },
  },
  '403': {
    name: 'Forbidden',
    applies: always,
    description:
      'The trial or plan of the workspace has ended, the plan does not include API access, or the scope of the key or the role of its creator does not allow the operation.',
    examples: {
      subscription_lapsed: {
        code: 'subscription_lapsed',
        message: 'Your plan has ended. Contact support to restore access.',
        retryable: false,
      },
      api_access_not_in_plan: {
        code: 'api_access_not_in_plan',
        message: "API access is not included in this workspace's plan",
        retryable: false,
      },
      missing_scope: {
        code: 'workspace_role_forbidden',
        message: 'This API key does not hold the audits:run scope',
        retryable: false,
      },
    },
  },
  '404': {
    name: 'NotFound',
    applies: ({ path }) => path.includes('{'),
    description: 'The record does not exist, or the key cannot reach its project.',
    examples: { not_found: { code: 'not_found', message: 'Project not found', retryable: false } },
  },
  '409': {
    name: 'Conflict',
    applies: ({ method }) => method !== 'get',
    description:
      'The current state refuses the write, such as a duplicate name, or the Idempotency-Key was reused with a different body, or its first request is still running or failed with an unknown outcome.',
    examples: {
      different_request: {
        code: 'idempotency_conflict',
        message: 'This Idempotency-Key was used with a different request',
        retryable: false,
      },
      in_progress: {
        code: 'idempotency_conflict',
        message: 'A request with this Idempotency-Key is still in progress',
        retryable: true,
      },
      outcome_unknown: {
        code: 'idempotency_outcome_unknown',
        message:
          'The earlier request with this Idempotency-Key failed and may have taken effect; check the resource before sending it again with a new key',
        retryable: false,
      },
    },
  },
  '415': {
    name: 'UnsupportedMediaType',
    applies: ({ hasBody }) => hasBody,
    description: 'A request body was sent without Content-Type: application/json.',
    examples: {
      unsupported_media_type: {
        code: 'unsupported_media_type',
        message: 'Content-Type must be application/json',
        retryable: false,
      },
    },
  },
  '422': {
    name: 'ValidationError',
    applies: always,
    description:
      'The request is malformed, a write has no Idempotency-Key, or (on some lists) the cursor is invalid.',
    examples: {
      validation_error: {
        code: 'validation_error',
        message: 'page: Unknown query parameter',
        retryable: false,
      },
    },
  },
  '429': {
    name: 'RateLimited',
    applies: always,
    description:
      'The key or workspace is over its rate limit. Wait Retry-After seconds, then retry.',
    examples: {
      rate_limited: { code: 'rate_limited', message: 'Too many requests', retryable: true },
    },
  },
  default: {
    name: 'UnexpectedError',
    applies: always,
    description:
      'Any other error, including 5xx. Branch on code; retryable says whether the same request can succeed later.',
    examples: {
      internal_error: {
        code: 'internal_error',
        message: 'An unexpected error occurred',
        retryable: true,
      },
    },
  },
} as const satisfies Record<string, Documented>;

const ERROR_SCHEMA: JsonSchema = {
  type: 'object',
  description: 'The body of every error response.',
  required: ['error'],
  properties: {
    error: {
      type: 'object',
      required: ['code', 'message', 'request_id', 'retryable'],
      properties: {
        code: { type: 'string', description: 'Stable machine-readable code to branch on.' },
        message: { type: 'string', description: 'What went wrong, for a person.' },
        request_id: { type: 'string', description: 'Quote this when you contact support.' },
        retryable: {
          type: 'boolean',
          description: 'Whether sending the same request again can succeed.',
        },
        details: {
          type: 'object',
          additionalProperties: true,
          description: 'Extra context for some codes.',
        },
      },
    },
  },
};

const HEADERS = {
  'RateLimit-Policy': {
    description: 'Each rate limit window with its quota (q, requests) and length (w, seconds).',
    schema: { type: 'string' },
    example: RATE_LIMIT_POLICY,
  },
  RateLimit: {
    description:
      'Requests remaining (r) and seconds until reset (t) for each window; on a 429, the window that ran out with r=0.',
    schema: { type: 'string' },
    example: '"key";r=587;t=42, "workspace";r=1150;t=42',
  },
  'Retry-After': {
    description: 'Seconds to wait before sending the request again.',
    schema: { type: 'integer', minimum: 1 },
    example: 42,
  },
};

function headerRefs(names: readonly (keyof typeof HEADERS)[]) {
  return Object.fromEntries(names.map((name) => [name, ref(`headers/${name}`)]));
}

export const RATE_LIMIT_HEADERS = headerRefs(['RateLimit-Policy', 'RateLimit']);

export const ERROR_COMPONENTS = {
  schemas: { Error: ERROR_SCHEMA },
  headers: HEADERS,
  responses: Object.fromEntries(
    Object.entries(ERRORS).map(([status, { name, description, examples }]) => [
      name,
      {
        description,
        ...(status === '429'
          ? { headers: headerRefs(['Retry-After', 'RateLimit-Policy', 'RateLimit']) }
          : {}),
        content: {
          'application/json': {
            schema: ref('schemas/Error'),
            examples: Object.fromEntries(
              Object.entries<Example>(examples).map(([label, error]) => [
                label,
                { value: { error: { ...error, request_id: REQUEST_ID } } satisfies ErrorEnvelope },
              ]),
            ),
          },
        },
      },
    ]),
  ),
};

export function errorResponses(operation: Shape) {
  return Object.fromEntries(
    Object.entries(ERRORS)
      .filter(([, documented]) => documented.applies(operation))
      .map(([status, { name }]) => [status, ref(`responses/${name}`)]),
  );
}
