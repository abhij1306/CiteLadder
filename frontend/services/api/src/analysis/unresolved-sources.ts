import { sql } from 'kysely';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { isRecord, record } from '../db/json.ts';
import type { UnresolvedEngines } from './aggregate.ts';
import { isGoogleHost } from './domains.ts';

const pages = policy.source_pages;
const ALL_RESOLVED: UnresolvedEngines = new Set();
const NESTED_COHORTS = ['comparison', 'brand_diagnostic', 'all'];

export const googleRedirect = (url: string) =>
  sql<boolean>`(${sql.ref(url)} like '%/goto%'
    and ${sql.ref(url)} ~* ${sql.lit(pages.google_redirect)})`;

export function hiddenSource(alias: string) {
  const domain = sql.ref(`${alias}.domain`);
  return sql<boolean>`(${googleRedirect(`${alias}.url`)}
    and (${domain} = '' or ${domain} ~* ${sql.lit(pages.google_host)}))`;
}

export const citedDomain = (alias: string) =>
  sql<string>`case when ${hiddenSource(alias)} then '' else ${sql.ref(`${alias}.domain`)} end`;

export const citedSourceClass = (alias: string) =>
  sql<string | null>`case when ${hiddenSource(alias)} then 'unresolved'
    else ${sql.ref(`${alias}.source_class`)} end`;

export const hidesSources = (analysisId: string) =>
  sql<boolean>`exists (select 1 from citations hidden_citation
    where hidden_citation.analysis_id = ${sql.ref(analysisId)}
      and ${hiddenSource('hidden_citation')})`;

type RunEngines = ReadonlyMap<string, UnresolvedEngines>;

export async function unresolvedEngines(
  db: Database,
  scope: { workspaceId: string },
  auditIds: readonly string[],
): Promise<RunEngines> {
  const found = new Map<string, Set<string>>();
  if (!auditIds.length) return found;
  const hidden = sql<number>`count(*) filter (where ${hiddenSource('citation')})`;
  const rows = await db
    .selectFrom('citations as citation')
    .innerJoin('response_analyses as answer', 'answer.id', 'citation.analysis_id')
    .select(['citation.audit_id', 'answer.logical_engine'])
    .where('citation.workspace_id', '=', scope.workspaceId)
    .where('answer.workspace_id', '=', scope.workspaceId)
    .where('citation.audit_id', 'in', [...new Set(auditIds)])
    .groupBy(['citation.audit_id', 'answer.logical_engine'])
    .having(sql<boolean>`${hidden} > count(*) * ${pages.max_unresolved_link_share}::float8`)
    .execute();
  for (const row of rows)
    found.set(row.audit_id, (found.get(row.audit_id) ?? new Set()).add(row.logical_engine));
  return found;
}

export const enginesOf = (runs: RunEngines, auditId: string) => runs.get(auditId) ?? ALL_RESOLVED;

type Stored = Record<string, unknown>;

const number = (value: unknown) => (typeof value === 'number' ? value : 0);
const total = (parts: readonly Stored[], value: (part: Stored) => number) =>
  parts.reduce((sum, part) => sum + value(part), 0);
const answersOf = (metrics: Stored) => number(metrics.total_completed);
const citationsOf = (metrics: Stored) => number(record(metrics.citation_totals).citations);

function googleShare(metrics: Stored): number {
  return Object.entries(record(metrics.citation_share_by_domain))
    .filter(([domain]) => isGoogleHost(domain))
    .reduce((sum, [, share]) => sum + number(share), 0);
}

function mayHideSources(stored: unknown): boolean {
  if (!isRecord(stored) || Object.hasOwn(stored, 'citation_response_count')) return false;
  return [stored, ...NESTED_COHORTS.map((cohort) => record(stored[cohort]))]
    .flatMap((cohort) => [cohort, ...Object.values(record(cohort.per_engine)).map(record)])
    .some((metrics) => googleShare(metrics) > pages.max_unresolved_link_share);
}

function withoutSources(metrics: Stored): Stored {
  const rows: unknown[] = Array.isArray(metrics.per_prompt) ? metrics.per_prompt : [];
  return {
    ...metrics,
    owned_citation_response_count: null,
    citation_response_count: 0,
    owned_citation_rate: null,
    mention_to_owned_citation_conversion: null,
    unintended_domain_citation_rate: null,
    competitor_citation_rate: Object.fromEntries(
      Object.keys(record(metrics.competitor_citation_rate)).map((name) => [name, null]),
    ),
    citation_totals: { citations: 0, owned_citations: 0, owned_share: null },
    citation_share_by_domain: {},
    citation_annotation_share_by_domain: {},
    domain_execution_citation_rate: {},
    domain_unique_url_share: {},
    domain_prompt_coverage: {},
    per_prompt: rows.map((row) => ({
      ...record(row),
      owned_cited_count: null,
      citation_repetitions: 0,
      qualified_owned_citation_rate: null,
      owned_stability: null,
    })),
  };
}

function pooled(parts: readonly Stored[], key: string, weigh: (part: Stored) => number) {
  const weight = total(parts, weigh);
  const names = new Set(parts.flatMap((part) => Object.keys(record(part[key]))));
  return Object.fromEntries(
    [...names].map((name) => [
      name,
      weight
        ? total(parts, (part) => number(record(part[key])[name]) * weigh(part)) / weight
        : null,
    ]),
  );
}

function mean(parts: readonly Stored[], key: string, weigh: (part: Stored) => number) {
  const measured = parts.filter((part) => typeof part[key] === 'number');
  const weight = total(measured, weigh);
  return weight ? total(measured, (part) => number(part[key]) * weigh(part)) / weight : null;
}

function cohortWithout(metrics: Stored, unresolved: UnresolvedEngines): Stored {
  if (!answersOf(metrics)) return metrics;
  const engines = Object.entries(record(metrics.per_engine));
  const known = engines.flatMap(([engine, part]) => (unresolved.has(engine) ? [] : [record(part)]));
  const answers = total(known, answersOf);
  const cleared = withoutSources(metrics);
  if (engines.length)
    cleared.per_engine = Object.fromEntries(
      engines.map(([engine, part]) => [
        engine,
        unresolved.has(engine) ? withoutSources(record(part)) : part,
      ]),
    );
  if (!answers) return cleared;
  const owned = total(known, (part) => number(part.owned_citation_response_count));
  const citations = total(known, citationsOf);
  const ownedCitations = total(known, (part) =>
    number(record(part.citation_totals).owned_citations),
  );
  const shares = pooled(known, 'citation_share_by_domain', citationsOf);
  return {
    ...cleared,
    owned_citation_response_count: owned,
    citation_response_count: answers,
    owned_citation_rate: owned / answers,
    mention_to_owned_citation_conversion: mean(
      known,
      'mention_to_owned_citation_conversion',
      (part) => number(part.brand_mention_count),
    ),
    unintended_domain_citation_rate: mean(known, 'unintended_domain_citation_rate', answersOf),
    competitor_citation_rate: pooled(known, 'competitor_citation_rate', answersOf),
    citation_totals: {
      citations,
      owned_citations: ownedCitations,
      owned_share: citations ? ownedCitations / citations : null,
    },
    citation_share_by_domain: shares,
    citation_annotation_share_by_domain: shares,
  };
}

function withoutHiddenSources(stored: unknown, unresolved: UnresolvedEngines): unknown {
  if (!unresolved.size || !isRecord(stored)) return stored;
  const nested = NESTED_COHORTS.filter((cohort) => isRecord(stored[cohort]));
  return {
    ...cohortWithout(stored, unresolved),
    ...Object.fromEntries(
      nested.map((cohort) => [cohort, cohortWithout(record(stored[cohort]), unresolved)]),
    ),
  };
}

export async function withKnownSources<Row extends { audit_id: string; metrics: unknown }>(
  db: Database,
  scope: { workspaceId: string },
  rows: readonly Row[],
): Promise<Row[]> {
  const suspect = rows.filter((row) => mayHideSources(row.metrics)).map((row) => row.audit_id);
  const runs = await unresolvedEngines(db, scope, suspect);
  return rows.map((row) =>
    runs.has(row.audit_id)
      ? { ...row, metrics: withoutHiddenSources(row.metrics, enginesOf(runs, row.audit_id)) }
      : row,
  );
}
