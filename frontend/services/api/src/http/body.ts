import type { Context } from 'hono';
import { z } from 'zod';
import { policy } from '../config.ts';
import { ApiError } from '../errors.ts';
import { holdsMoreValuesThan } from './json-values.ts';
import { RequestValidationError, type ValidationEntry } from './params.ts';
import { parseRequestDate } from './datetimes.ts';

const dateFields = new WeakMap<z.ZodType, Set<string>>();

function datesOf(schema: z.ZodType): Set<string> {
  let fields = dateFields.get(schema);
  if (!fields) {
    const properties = z.toJSONSchema(schema, { io: 'input' }).properties ?? {};
    fields = new Set(
      Object.entries(properties)
        .filter(([, field]) => typeof field === 'object' && field.format === 'date')
        .map(([key]) => key),
    );
    dateFields.set(schema, fields);
  }
  return fields;
}

function issueType(issue: z.core.$ZodIssue, at: unknown, dateField: boolean): string {
  if (at === undefined && issue.path.length > 0) return 'missing';
  const malformed = issue.code === 'invalid_type' || issue.code === 'invalid_format';
  if (at !== undefined && dateField && malformed)
    return typeof at === 'string' ? 'date_parsing' : 'date_type';
  switch (issue.code) {
    case 'invalid_type':
      if (at === undefined) return 'missing';
      return issue.expected === 'object' ? 'model_attributes_type' : `${issue.expected}_type`;
    case 'too_small':
      return 'string_too_short';
    case 'too_big':
      return 'string_too_long';
    case 'invalid_format':
      return issue.format === 'date' ? 'date_parsing' : 'value_error';
    case 'invalid_value':
      return 'literal_error';
    default:
      return 'value_error';
  }
}

type JsonMedia = 'application/json' | 'application/reports+json';

export async function readBody<T extends z.ZodType>(
  c: Context,
  schema: T,
  media: JsonMedia = 'application/json',
): Promise<z.output<T>> {
  const value = await readOptionalBody(c, schema, media);
  if (value === null)
    throw new RequestValidationError([{ loc: [], message: 'Field required', type: 'missing' }]);
  return value;
}

function declares(c: Context, media: JsonMedia): boolean {
  return c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase() === media;
}

export async function readOptionalBody<T extends z.ZodType>(
  c: Context,
  schema: T,
  media: JsonMedia = 'application/json',
): Promise<z.output<T> | null> {
  let value: unknown;
  const raw = await c.req.text();
  if (!raw) return null;
  if (!declares(c, media)) throw new ApiError(415, `Content-Type must be ${media}`);
  try {
    value = JSON.parse(raw);
  } catch (error) {
    const position =
      error instanceof SyntaxError ? /position (\d+)/u.exec(error.message)?.[1] : undefined;
    const offset = position === undefined ? raw.length : Number(position);
    throw new RequestValidationError([
      {
        loc: [String(Array.from(raw.slice(0, offset)).length)],
        message: 'Invalid JSON',
        type: 'json_invalid',
      },
    ]);
  }
  if (value === null) return null;
  const { request_body_max_values: maxValues, validation_errors_max: maxErrors } = policy.api;
  if (holdsMoreValuesThan(value, maxValues))
    throw new ApiError(413, `Request body holds more than ${maxValues} values`);
  const dates = datesOf(schema);
  const isDate = (key: string) => dates.has(key);
  if (value && typeof value === 'object' && !Array.isArray(value))
    value = Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        isDate(key) && typeof item === 'string' ? (parseRequestDate(item) ?? item) : item,
      ]),
    );
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  const { issues } = result.error;
  const errors: ValidationEntry[] = issues.slice(0, maxErrors).flatMap((issue) => {
    if (issue.code === 'unrecognized_keys')
      return issue.keys.slice(0, maxErrors).map((key) => ({
        loc: [...issue.path.map(String), key],
        message: issue.message,
        type: 'extra_forbidden',
      }));
    const at = issue.path.reduce<unknown>(
      (current, key) =>
        current && typeof current === 'object'
          ? (current as Record<PropertyKey, unknown>)[key]
          : undefined,
      value,
    );
    const type = issueType(issue, at, isDate(String(issue.path[0])));
    return [{ loc: issue.path.map(String), message: issue.message, type }];
  });
  const total = issues.reduce(
    (sum, issue) => sum + (issue.code === 'unrecognized_keys' ? issue.keys.length : 1),
    0,
  );
  throw new RequestValidationError(errors, total);
}
