import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { z } from 'zod';
import type { Database } from '../db/database.ts';
import { WorkspaceScope } from '../db/workspace-scope.ts';
import { policy } from '../config.ts';
import { normalizeDomain } from '../analysis/domains.ts';
import { normalizeQuery as foldQuery } from '../traffic/normalization.ts';
import { compareText } from '../text-order.ts';
import { overrideBody } from '../routes/demand-contracts.ts';
import { RequestValidationError } from '../http/params.ts';

const queryClassification = overrideBody.shape.classification;
export type QueryClassification = z.infer<typeof queryClassification>;

export function normalizeQuery(value: string): string {
  return (foldQuery(value).match(/[\p{L}\p{N}_]+/gu) ?? []).join(' ');
}
export type Classification = {
  normalized_query: string;
  classification: QueryClassification;
  matched_terms: string[];
  classifier_version: string;
  override_id: string | null;
};
type BrandNames = Readonly<{ brand_name: string; aliases: string[]; owned_domains: string[] }>;

export class BrandVocabulary {
  private readonly canonical: string;
  private readonly domains = new Set<string>();
  private readonly terms: Set<string>;
  private readonly lengths: number[];

  constructor(brand: BrandNames) {
    for (const value of brand.owned_domains) {
      const term = normalizeQuery(normalizeDomain(value).split('.')[0] ?? '');
      if (!term) continue;
      this.domains.add(term);
      this.domains.add(term.replaceAll(' ', ''));
    }
    this.canonical = normalizeQuery(brand.brand_name);
    this.terms = new Set([this.canonical, ...brand.aliases.map(normalizeQuery), ...this.domains]);
    this.terms.delete('');
    this.lengths = [...new Set([...this.terms].map((term) => term.split(' ').length))];
  }

  matches(normalized: string): string[] {
    const words = normalized.split(' ');
    const matched = new Set<string>();
    for (const length of this.lengths)
      for (let at = 0; at + length <= words.length; at += 1) {
        const phrase = words.slice(at, at + length).join(' ');
        if (this.terms.has(phrase)) matched.add(phrase);
      }
    return [...matched].sort(compareText);
  }

  classify(query: string): Classification {
    const normalized = normalizeQuery(query);
    const matched = this.matches(normalized);
    const ambiguous =
      this.canonical.split(' ').length === 1 &&
      matched.includes(this.canonical) &&
      !matched.some((term) => this.domains.has(term));
    let classification: 'non_branded' | 'ambiguous' | 'branded' = 'branded';
    if (!matched.length) classification = 'non_branded';
    else if (ambiguous) classification = 'ambiguous';
    return {
      normalized_query: normalized,
      classification,
      matched_terms: matched,
      classifier_version: policy.demand.BRANDED_QUERY_CLASSIFIER_VERSION,
      override_id: null,
    };
  }
}

export async function classifyProjectQueries(
  db: Database,
  workspaceId: string,
  projectId: string,
  queries: string[],
): Promise<Map<string, Classification>> {
  const values = [...new Set(queries.map(normalizeQuery).filter(Boolean))].sort(compareText);
  const result = new Map<string, Classification>();
  if (!values.length) return result;
  const scope = new WorkspaceScope(workspaceId);
  const project = await scope
    .selectFrom(db, 'projects')
    .select(['id', 'brand_name'])
    .where('id', '=', projectId)
    .executeTakeFirst();
  if (!project) return result;
  const brand = await scope
    .selectFrom(db, 'brands')
    .select(['id', 'name'])
    .where('project_id', '=', projectId)
    .executeTakeFirst();
  const aliases = brand
    ? await scope
        .selectFrom(db, 'brand_aliases')
        .select('alias')
        .where('brand_id', '=', brand.id)
        .execute()
    : [];
  const domains = await scope
    .selectFrom(db, 'owned_domains')
    .select('domain')
    .where('project_id', '=', projectId)
    .execute();
  const overrides = await scope
    .selectFrom(db, 'branded_query_overrides')
    .selectAll()
    .where('project_id', '=', projectId)
    .where(sql<boolean>`normalized_query = any(${values}::text[])`)
    .distinctOn('normalized_query')
    .orderBy('normalized_query')
    .orderBy('ordinal', 'desc')
    .execute();
  const vocabulary = new BrandVocabulary({
    brand_name: brand?.name ?? project.brand_name,
    aliases: aliases.map((r) => r.alias),
    owned_domains: domains.map((r) => r.domain),
  });
  const byQuery = new Map(overrides.map((r) => [r.normalized_query, r]));
  for (const query of values) {
    const override = byQuery.get(query);
    result.set(
      query,
      override
        ? {
            normalized_query: query,
            classification: queryClassification.parse(override.classification),
            matched_terms: [],
            classifier_version: override.classifier_version,
            override_id: override.id,
          }
        : vocabulary.classify(query),
    );
  }
  return result;
}

export async function overrideClassification(
  db: Database,
  scope: Readonly<{ workspaceId: string; projectId: string; userId: string }>,
  input: z.output<typeof overrideBody>,
): Promise<Classification> {
  const normalized = normalizeQuery(input.query);
  if (!normalized)
    throw new RequestValidationError([
      { loc: ['query'], type: 'value_error', message: 'Query must contain searchable characters' },
    ]);
  const id = randomUUID();
  await db
    .insertInto('branded_query_overrides')
    .values({
      id,
      workspace_id: scope.workspaceId,
      project_id: scope.projectId,
      actor_user_id: scope.userId,
      normalized_query: normalized,
      classification: input.classification,
      classifier_version: policy.demand.BRANDED_QUERY_CLASSIFIER_VERSION,
      created_at: new Date(),
    })
    .execute();
  return {
    normalized_query: normalized,
    classification: input.classification,
    matched_terms: [],
    classifier_version: policy.demand.BRANDED_QUERY_CLASSIFIER_VERSION,
    override_id: id,
  };
}
