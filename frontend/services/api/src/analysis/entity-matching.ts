import { entityMatchingModeSchema } from '@citeladder/contracts/project';
import { z } from 'zod';

import { policy } from '../config.ts';
import { record } from '../db/json.ts';
import { DENSE_SCRIPT, normalizeAlias } from './aliases.ts';

const A = policy.audits.analysis;

const personRule = z.object({
  mode: entityMatchingModeSchema,
  context_terms: z.array(z.string()).default([]),
  exclusion_phrases: z.array(z.string()).default([]),
});
const entityPolicy = personRule.extend({ common_word: z.boolean().default(false) });
export type EntityRule = z.infer<typeof personRule>;
export type EntityPolicy = z.infer<typeof entityPolicy>;

const storedMatching = z
  .object({
    entities: z.record(z.string(), personRule).default({}).catch({}),
    common_words: z.record(z.string(), z.boolean()).default({}).catch({}),
  })
  .catch({ entities: {}, common_words: {} });
const frozenMatching = z
  .object({ entities: z.record(z.string(), entityPolicy).default({}) })
  .catch({ entities: {} });

export type MatchedEntity = { name: string; aliases: readonly string[] };

export const entityKey = (name: string) => normalizeAlias(name);

export const singleWordNames = (entity: MatchedEntity) =>
  [entity.name, ...entity.aliases].flatMap((name) => {
    const key = entityKey(name);
    return key && !key.includes(' ') && !DENSE_SCRIPT.test(key)
      ? [[key, name.trim()] as const]
      : [];
  });

const storedBlock = (businessContext: unknown) =>
  storedMatching.parse(record(businessContext).entity_matching ?? {});

export function storedEntityMatching(businessContext: unknown): Record<string, EntityRule> {
  return storedBlock(businessContext).entities;
}

export function storedCommonWords(businessContext: unknown): Record<string, boolean> {
  return storedBlock(businessContext).common_words;
}

export function frozenEntityPolicies(configuration: unknown): Record<string, EntityPolicy> {
  return frozenMatching.parse(record(configuration).entity_matching ?? {}).entities;
}

export function projectEntityMatching(
  businessContext: unknown,
  entities: readonly MatchedEntity[],
): Record<string, EntityPolicy> {
  const { entities: saved, common_words: flags } = storedBlock(businessContext);
  return Object.fromEntries(
    entities
      .filter((entity) => entity.name.trim())
      .map((entity) => {
        const key = entityKey(entity.name);
        const common = singleWordNames(entity).some(([word]) => flags[word] ?? true);
        const rule: EntityRule = saved[key] ?? {
          mode: common ? 'context_required' : 'always',
          context_terms: [],
          exclusion_phrases: [],
        };
        return [key, { ...rule, common_word: common }];
      }),
  );
}

export const matchingBlock = (
  entities: Record<string, EntityRule | EntityPolicy>,
  commonWords?: Record<string, boolean>,
) => ({
  version: A.entity_matching_version,
  entities,
  ...(commonWords ? { common_words: commonWords } : {}),
});

export const frozenEntityMatching = (effective: Record<string, EntityPolicy>) =>
  matchingBlock(effective);
