import { scalarText } from '../../text-order.ts';
import { analysisPolicy } from './policy.ts';

const sd = analysisPolicy.structured_data;

export type JsonObject = Record<string, unknown>;

export const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
export const isEmpty = (value: unknown) =>
  value === null ||
  value === undefined ||
  value === '' ||
  (Array.isArray(value) && !value.length) ||
  (isObject(value) && !Object.keys(value).length);
export const bounded = (value: string, max: number) => value.slice(0, max);
export const objects = (value: unknown): JsonObject[] =>
  (Array.isArray(value) ? value : [value]).filter(isObject);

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

export function firstString(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (isObject(value)) return firstString(value.name);
  if (Array.isArray(value))
    for (const item of value) {
      const text = firstString(item);
      if (text) return text;
    }
  return '';
}

export function relationshipUrl(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (isObject(value)) return relationshipUrl(value['@id'] || value.url);
  if (Array.isArray(value))
    for (const item of value) {
      const url = relationshipUrl(item);
      if (url) return url;
    }
  return '';
}

export function values(value: unknown): string[] {
  const found: string[] = [];
  if (Array.isArray(value)) for (const item of value) found.push(...values(item));
  else if (isObject(value))
    for (const key of sd.product_nested_value_keys) {
      const text = firstString(value[key]);
      if (text) found.push(text);
    }
  else found.push(scalarText(value).trim());
  return [
    ...new Set(found.filter(Boolean).map((item) => bounded(item, sd.product_max_value_chars))),
  ].slice(0, sd.product_max_values);
}
