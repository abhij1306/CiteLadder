import { describe, expect, it } from 'vitest';

import { frozenComparisonKey } from '../src/analysis/comparison.ts';

const configuration = {
  brand_name: 'Café Zoë',
  brand_aliases: ['Cafe Zoe', 'カフェゾーイ', 'Zoë ☕'],
  owned_domains: ['cafezoe.example'],
  unintended_domains: [],
  competitors: [
    { id: 'c1', name: 'Bäckerei "Nord"', aliases: ['Nord\\Süd'], domains: ['nord.example'] },
  ],
  country_code: 'DE',
  language_code: 'de',
  benchmark_mode: 'controlled_localized',
  panel_hash: 'panel-1',
  products_services: ['Kuchen 🎂'],
  audit_scope: 'brand',
  repetitions: 2,
  system_instruction: null,
  entity_matching: {
    version: 'entity-matching-1',
    entities: {
      'café zoë': { mode: 'always', context_terms: [], exclusion_phrases: [], common_word: false },
    },
  },
  engine_routes: {
    chatgpt: { transport_provider: 'openai', transport_model: 'm1', retrieval_enabled: true },
    gemini: { transport_provider: 'google', transport_model: 'm2' },
  },
  measurement_policy: {
    retrieval_enabled: true,
    max_output_tokens: 900,
    answer_instruction: 'Antworte kurz – mit Quellen.',
  },
};

describe('the comparison key of a frozen configuration', () => {
  it.each([
    [[null], '4fdaa4b85786133b7902c5b170e482894c15361e9a25064f7b2494f7b6ef92bf'],
    [['chatgpt'], '5c8590fbb9da3d43f6dd5f3490c5d601810c0dd1eacf0454f07928884905cd10'],
    [[null, false], '15ed85c0c53c0f09e986e695d226787ad92a2f6d89c86c8f52ad6d99d304f360'],
    [[null, false, false], '7a3dc0f5b892eabc35f66aa538013c5a50c27ec90bfb3b0845aadca9a5e6da4b'],
    [['claude'], null],
  ] as const)('stays what stored runs were grouped by for %j', (variant, key) => {
    const [engine, includePanel, includeEngines] = variant;
    expect(frozenComparisonKey(configuration, engine, includePanel, includeEngines)).toBe(key);
  });

  it('reads a run configuration once for each kind of key', () => {
    let reads = 0;
    const run = new Proxy(configuration, {
      get(target, key, receiver) {
        if (key === 'brand_aliases') reads += 1;
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    for (let at = 0; at < 100; at++) {
      frozenComparisonKey(run);
      frozenComparisonKey(run, 'chatgpt');
    }
    expect(reads).toBe(2);
  });
});
