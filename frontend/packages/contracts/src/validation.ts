import type { z } from 'zod';

function withoutKeys(data: unknown, issues: readonly z.core.$ZodIssueUnrecognizedKeys[]): unknown {
  const known: unknown = structuredClone(data);
  for (const { path, keys } of issues) {
    const holder = path.reduce<unknown>(
      (value, key) =>
        typeof value === 'object' && value !== null ? Reflect.get(value, key) : undefined,
      known,
    );
    if (typeof holder !== 'object' || holder === null) continue;
    for (const key of keys) Reflect.deleteProperty(holder, key);
  }
  return known;
}

// ---------------------------------------------------------------------------
// strictValidate — fail loud on declared-field drift
// ---------------------------------------------------------------------------

/**
 * Validate `data` against `schema`, throwing a descriptive error tagged with
 * `context` on any mismatch of a DECLARED field. The backend is the source of
 * truth: a failure here means `schemas.ts` is out of sync and must be fixed —
 * never swallowed. Unknown keys are stripped by `responseObject` (tolerated
 * additive drift). The native API and browser share these schema definitions.
 */
export function strictValidate<T>(schema: z.ZodType<T>, data: unknown, context: string): T {
  let result = schema.safeParse(data);
  const unknown = result.error?.issues.filter((issue) => issue.code === 'unrecognized_keys');
  if (unknown?.length) result = schema.safeParse(withoutKeys(data, unknown));
  if (!result.success)
    throw new Error(`API validation failure in ${context}: ${result.error.message}`);
  return result.data;
}
