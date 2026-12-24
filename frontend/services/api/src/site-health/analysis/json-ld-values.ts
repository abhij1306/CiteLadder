import { scalarText } from '../../text-order.ts';
import { analysisPolicy, limits } from './policy.ts';

const sd = analysisPolicy.structured_data;

export type JsonObject = Record<string, unknown>;

export const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const hasNoKeys = (value: JsonObject) => {
  for (const key in value) if (Object.hasOwn(value, key)) return false;
  return true;
};
export const isEmpty = (value: unknown) =>
  value === null ||
  value === undefined ||
  value === '' ||
  (Array.isArray(value) && !value.length) ||
  (isObject(value) && hasNoKeys(value));
export const bounded = (value: string, max: number) => value.slice(0, max);

export function firstObject(value: unknown): JsonObject {
  if (Array.isArray(value)) return value.find(isObject) ?? {};
  return isObject(value) ? value : {};
}

export function pathValue(object: unknown, path: string): unknown {
  let current = object;
  for (const segment of path.split('.')) {
    if (Array.isArray(current)) current = current.find(isObject);
    if (!isObject(current)) return undefined;
    current = current[segment];
    if (current === null || current === undefined) return undefined;
  }
  return current;
}

type Nested = JsonObject | readonly unknown[];

function nestedReader<T extends NonNullable<unknown>>(
  scalar: (value: unknown) => T,
  nested: (value: Nested, read: (value: unknown) => T) => T,
) {
  const cache = new WeakMap<Nested, T>();
  const readAt = (value: unknown, depth: number): T => {
    if (!Array.isArray(value) && !isObject(value)) return scalar(value);
    if (depth >= limits.jsonld_depth) return scalar(undefined);
    const known = cache.get(value);
    if (known !== undefined) return known;
    const found = nested(value, (child) => readAt(child, depth + 1));
    cache.set(value, found);
    return found;
  };
  return (value: unknown) => readAt(value, 0);
}

function firstFound(items: readonly unknown[], read: (item: unknown) => string) {
  for (const item of items) {
    const text = read(item);
    if (text) return text;
  }
  return '';
}
const trimmedString = (value: unknown) => (typeof value === 'string' ? value.trim() : '');

export const firstString = nestedReader(trimmedString, (value, read) =>
  isObject(value) ? read(value.name) : firstFound(value, read),
);

export const relationshipUrl = nestedReader(trimmedString, (value, read) =>
  isObject(value) ? read(value['@id'] || value.url) : firstFound(value, read),
);

function distinctValues(found: Iterable<string>) {
  const kept = new Set<string>();
  for (const item of found) {
    if (item) kept.add(bounded(item, sd.product_max_value_chars));
    if (kept.size >= sd.product_max_values) break;
  }
  return [...kept];
}

export const values = nestedReader(
  (value) => distinctValues([scalarText(value).trim()]),
  (value, read) =>
    distinctValues(
      isObject(value)
        ? sd.product_nested_value_keys.map((key) => firstString(value[key]))
        : value.flatMap(read),
    ),
);
