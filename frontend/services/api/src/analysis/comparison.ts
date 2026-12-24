import { createHash } from 'node:crypto';
import { readFrozenConfiguration } from '../audits/frozen-configuration.ts';
import { record } from '../db/json.ts';

export function compareIdentityText(left: string, right: string): number {
  let index = 0;
  while (index < left.length && index < right.length) {
    const a = left.codePointAt(index)!;
    const difference = a - right.codePointAt(index)!;
    if (difference) return difference;
    index += a > 0xffff ? 2 : 1;
  }
  return left.length - right.length;
}

function comparisonJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(comparisonJson).join(', ')}]`;
  if (value && typeof value === 'object')
    return `{${Object.entries(value)
      .sort(([a], [b]) => compareIdentityText(a, b))
      .map(([key, item]) => `${comparisonJson(key)}: ${comparisonJson(item)}`)
      .join(', ')}}`;
  return JSON.stringify(value ?? null).replaceAll(
    /[\u007f-\uffff]/g,
    (unit) => String.raw`\u${(unit.codePointAt(0) ?? 0).toString(16).padStart(4, '0')}`,
  );
}
export const comparisonHash = (value: unknown) =>
  createHash('sha256').update(comparisonJson(value)).digest('hex');
const comparisonKeys = new WeakMap<object, Map<string, string | null>>();

export function frozenComparisonKey(
  configuration: unknown,
  engine: string | null = null,
  includePanel = true,
  includeEngines = true,
): string | null {
  const config = record(configuration);
  const known = comparisonKeys.get(config) ?? new Map<string, string | null>();
  comparisonKeys.set(config, known);
  const variant = JSON.stringify([engine, includePanel, includeEngines]);
  let key = known.get(variant);
  if (key === undefined) {
    key = comparisonKey(config, { engine, includePanel, includeEngines });
    known.set(variant, key);
  }
  return key;
}

function comparisonKey(
  config: Record<string, unknown>,
  {
    engine,
    includePanel,
    includeEngines,
  }: { engine: string | null; includePanel: boolean; includeEngines: boolean },
): string | null {
  const policyKey = 'measurement_policy';
  const required = [
    'brand_name',
    'brand_aliases',
    'owned_domains',
    'competitors',
    'country_code',
    'language_code',
    'benchmark_mode',
    'engine_routes',
    policyKey,
  ];
  if (required.some((k) => !Object.hasOwn(config, k)) || (includePanel && !config.panel_hash))
    return null;
  const routes = record(config.engine_routes);
  const chosen = engine ? { [engine]: routes[engine] } : routes;
  if (
    !Object.keys(chosen).length ||
    Object.values(chosen).some((v) => !record(v).transport_provider || !record(v).transport_model)
  )
    return null;
  const measurement = readFrozenConfiguration(config).measurement_policy;
  const fields = ['retrieval_enabled', 'max_output_tokens', 'answer_instruction'] as const;
  if (fields.some((k) => measurement[k] === undefined)) return null;
  const identity = {
    ...Object.fromEntries(
      required.filter((k) => k !== 'engine_routes' && k !== policyKey).map((k) => [k, config[k]]),
    ),
    ...(config.entity_matching ? { entity_matching: config.entity_matching } : {}),
    panel: includePanel ? (config.panel_hash ?? null) : null,
    routes: includeEngines
      ? Object.fromEntries(
          Object.entries(chosen).map(([name, v]) => [
            name,
            Object.fromEntries(
              ['transport_provider', 'transport_model', 'retrieval_enabled'].map((k) => [
                k,
                record(v)[k] ?? null,
              ]),
            ),
          ]),
        )
      : null,
    measurement_policy: Object.fromEntries(fields.map((k) => [k, measurement[k]])),
    ...Object.fromEntries(
      [
        'audit_scope',
        'repetitions',
        'system_instruction',
        'products_services',
        'unintended_domains',
      ].map((k) => [k, config[k] ?? null]),
    ),
  };
  return comparisonHash(identity);
}
