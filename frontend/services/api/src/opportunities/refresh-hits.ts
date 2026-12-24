import { queryRelevanceSchema } from '@citeladder/contracts/opportunity-evidence';

import { policy } from '../config.ts';
import { siteHealth } from '../config/site-health.ts';
import { rules } from '../analysis/opportunities/detectors.ts';
import type { DetectorHit } from '../analysis/opportunities/evidence.ts';
import { targetKey, type TargetRef } from '../analysis/opportunities/targets.ts';
import { hiddenSource } from '../analysis/unresolved-sources.ts';
import type { Database } from '../db/database.ts';
import { WorkspaceScope } from '../db/workspace-scope.ts';
import { record } from '../db/json.ts';
import { productMetricHits } from './product-metric-rules.ts';
import type { DemandSource, Scope } from './sources.ts';
import { compareText } from '../text-order.ts';

const o = policy.opportunity.opportunities;
const r = siteHealth.change_intel;
type Json = Record<string, unknown>;

const RULE_BY_CLASS: Readonly<Record<string, string>> = {
  [r.class_regression]: 'site_change_potential_regression',
  [r.class_critical]: 'site_change_critical_regression',
};

export function changeRule(row: {
  change_class: string;
  field: string;
  after: unknown;
}): string | null {
  if (Object.hasOwn(RULE_BY_CLASS, row.change_class)) return RULE_BY_CLASS[row.change_class]!;
  const after = row.after;
  if (
    row.field !== r.change_field ||
    after === null ||
    typeof after !== 'object' ||
    Array.isArray(after)
  )
    return null;
  const evidence = after as Json;
  if (
    evidence.comparison_coverage !== 'complete' ||
    evidence.metadata_consistency !== 'inconsistent'
  )
    return null;
  if (evidence.content_change_classification === 'unchanged') return 'site_change_cosmetic_refresh';
  if (evidence.content_change_classification === 'minor_change')
    return 'site_change_metadata_inconsistency';
  return null;
}

type ChangeCrawl = {
  id: string;
  project_id: string;
  analyzer_version: string;
  extractor_version: string;
};

export async function changeHits(
  db: Database,
  workspaceId: string,
  crawl: ChangeCrawl,
): Promise<DetectorHit[]> {
  const scope = new WorkspaceScope(workspaceId);
  const snapshot = await scope
    .selectFrom(db, 'site_change_snapshots')
    .select(['id', 'crawl_a_id', 'crawl_b_id', 'complete_pair', 'coverage'])
    .where('project_id', '=', crawl.project_id)
    .where('crawl_b_id', '=', crawl.id)
    .where('state', '=', r.state_available)
    .where('analyzer_version', '=', r.analyzer_version)
    .where('page_analyzer_version', '=', crawl.analyzer_version)
    .where('extractor_version', '=', crawl.extractor_version)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst();
  if (!snapshot) return [];
  const rows = await scope
    .selectFrom(db, 'site_change_observations')
    .select(['id', 'site_url_id', 'field', 'change_class', 'normalized_url'])
    .select(['source_analysis_a_id', 'source_analysis_b_id', 'before_value', 'after_value'])
    .where('snapshot_id', '=', snapshot.id)
    .where('expected', 'is', false)
    .where((eb) =>
      eb.or([
        eb('change_class', 'in', Object.keys(RULE_BY_CLASS)),
        eb('field', '=', r.change_field),
      ]),
    )
    .orderBy('normalized_url')
    .orderBy('field')
    .orderBy('id')
    .limit(r.max_observations)
    .execute();
  return rows.flatMap((row) => changeHit(snapshot, row) ?? []);
}

type ChangePair = {
  id: string;
  crawl_a_id: string | null;
  crawl_b_id: string;
  complete_pair: boolean;
  coverage: unknown;
};
type ChangeRow = {
  id: string;
  site_url_id: string;
  field: string;
  change_class: string;
  normalized_url: string;
  source_analysis_a_id: string | null;
  source_analysis_b_id: string | null;
  before_value: unknown;
  after_value: unknown;
};

function changeHit(pair: ChangePair, row: ChangeRow): DetectorHit | null {
  const rule = changeRule({
    change_class: row.change_class,
    field: row.field,
    after: row.after_value,
  });
  if (rule === null) return null;
  return {
    rule_id: rule,
    target: {
      kind: 'site_change',
      site_url_id: row.site_url_id,
      field: row.field,
      url: row.normalized_url,
    },
    evidence: {
      change_snapshot_id: pair.id,
      change_observation_id: row.id,
      crawl_a_id: pair.crawl_a_id,
      crawl_b_id: pair.crawl_b_id,
      field: row.field,
      before_value: row.before_value,
      after_value: row.after_value,
      change_class: row.change_class,
      complete_pair: pair.complete_pair,
      coverage: { ...record(pair.coverage) },
    },
    source_analysis_ids: [row.source_analysis_a_id, row.source_analysis_b_id].filter(
      (value): value is string => value !== null,
    ),
    source_issue_ids: [],
    source_metric_ids: [pair.id, row.id],
    value_factor: o.SITE_VALUE_FACTOR,
    gap_factor: o.SITE_GAP_FACTOR,
  };
}

type DemandSignal = {
  id: string;
  signal_type: string;
  identity_hash: string;
  priority_score: number | null;
  metrics: unknown;
  coverage: unknown;
  limitations: unknown;
  evidence: unknown;
};

function demandTargets(
  kind: string,
  target: string,
  resolved: string,
): [string | null, string | null] {
  if (kind === 'page') return [target, null];
  if (kind === 'query') return [resolved || null, target];
  return [null, null];
}

function demandHit(snapshotId: string, signal: DemandSignal): DetectorHit | null {
  const evidence = record(signal.evidence);
  const text = (value: unknown) => (typeof value === 'string' ? value : '');
  const target = text(evidence.target);
  if (!target) return null;
  const [url, query] = demandTargets(
    text(evidence.target_kind),
    target,
    text(evidence.resolved_page_url),
  );
  const ruleIds: Record<string, string> = o.DEMAND_SIGNAL_RULE_IDS;
  const metricIds = evidence.source_metric_row_ids;
  return {
    rule_id: ruleIds[signal.signal_type]!,
    target: { kind: 'demand', identity_hash: signal.identity_hash, url, query },
    evidence: {
      demand_snapshot_id: snapshotId,
      demand_signal_id: signal.id,
      signal_type: signal.signal_type,
      metrics: { ...record(signal.metrics) },
      coverage: { ...record(signal.coverage) },
      limitations: Array.isArray(signal.limitations) ? [...signal.limitations] : [],
      query_relevance:
        evidence.query_relevance == null
          ? null
          : queryRelevanceSchema
              .catch({ state: 'unknown', reason: 'invalid_evidence' })
              .parse(evidence.query_relevance),
    },
    source_analysis_ids: [],
    source_issue_ids: [],
    source_metric_ids: Array.isArray(metricIds) ? [...metricIds] : [],
    value_factor: Math.max(
      o.DEMAND_SIGNAL_VALUE_FACTOR_FLOOR,
      Math.min(1, (signal.priority_score || 0) / o.DEMAND_SIGNAL_PRIORITY_SCALE),
    ),
    gap_factor: o.DEMAND_SIGNAL_GAP_FACTOR,
  };
}

export async function demandHits(
  db: Database,
  scope: Scope,
  snapshot: DemandSource | null,
): Promise<DetectorHit[]> {
  if (snapshot === null) return [];
  const signals = await new WorkspaceScope(scope.workspaceId)
    .selectFrom(db, 'demand_signals')
    .select(['id', 'signal_type', 'identity_hash', 'priority_score', 'limitations'])
    .select(['metrics', 'coverage', 'evidence'])
    .where('project_id', '=', scope.projectId)
    .where('snapshot_id', '=', snapshot.id)
    .where('signal_type', 'in', policy.demand.DEMAND_OPPORTUNITY_SIGNAL_TYPES)
    .where('state', '=', 'active')
    .orderBy('identity_hash')
    .orderBy('id')
    .execute();
  return signals.flatMap((signal) => demandHit(snapshot.id, signal) ?? []);
}

function commerceHit(
  rule: string,
  target: Extract<TargetRef, { kind: 'product' | 'category' | 'catalog' }>,
  evidence: Json,
  metricIds: string[],
  analysisIds: string[] = [],
): DetectorHit {
  return {
    rule_id: rule,
    target,
    evidence,
    source_analysis_ids: analysisIds,
    source_issue_ids: [],
    source_metric_ids: metricIds,
    value_factor: o.COMMERCE_VALUE_FACTOR,
    gap_factor: o.COMMERCE_GAP_FACTOR,
  };
}

type ShelfSnapshot = {
  id: string;
  target_id: string;
  target_kind: string;
  product_visibility: number;
};

const CATALOG_FIELDS = ['name', 'description', 'brand', 'price', 'currency'] as const;
type CatalogProduct = Record<(typeof CATALOG_FIELDS)[number], unknown> & { id: string };

const missingFields = (product: CatalogProduct) =>
  CATALOG_FIELDS.filter((field) => product[field] === null || product[field] === '');

function missingFieldHit(
  product: CatalogProduct,
  observationIds: string[],
  catalogWide: ReadonlySet<string>,
): DetectorHit | null {
  const missing = missingFields(product).filter((field) => !catalogWide.has(field));
  if (!missing.length || !observationIds.length) return null;
  return commerceHit(
    o.RULE_CATALOG_FIELDS_MISSING,
    { kind: 'product', product_id: product.id },
    { product_id: product.id, product_name: product.name, missing_fields: missing },
    observationIds,
  );
}

async function catalogFieldHits(db: Database, scope: Scope): Promise<DetectorHit[]> {
  const rule = rules[o.RULE_CATALOG_FIELDS_MISSING]!;
  if (!rule.enabled) return [];
  const workspace = new WorkspaceScope(scope.workspaceId);
  const products = await workspace
    .selectFrom(db, 'commerce_products')
    .select(['id', ...CATALOG_FIELDS])
    .where('project_id', '=', scope.projectId)
    .where('lifecycle_state', '=', 'active')
    .orderBy('id')
    .execute();
  const observations = await workspace
    .selectFrom(db, 'commerce_product_observations')
    .select(['id', 'product_id'])
    .where('project_id', '=', scope.projectId)
    .orderBy('id')
    .execute();
  const byProduct = new Map<string, string[]>();
  for (const row of observations)
    byProduct.set(row.product_id, [...(byProduct.get(row.product_id) ?? []), row.id]);
  const observed = products.filter((product) => byProduct.has(product.id));
  const catalogWide = new Set(
    observed.length >= o.CATALOG_WIDE_MIN_PRODUCTS
      ? CATALOG_FIELDS.filter((field) =>
          observed.every((product) => missingFields(product).includes(field)),
        )
      : [],
  );
  const perProduct = products.flatMap((product) => {
    const found = missingFieldHit(product, byProduct.get(product.id) ?? [], catalogWide);
    return found ? [found] : [];
  });
  if (!catalogWide.size) return perProduct;
  const catalogHit = commerceHit(
    o.RULE_CATALOG_FIELDS_MISSING,
    { kind: 'catalog' },
    { product_count: observed.length, missing_fields: [...catalogWide] },
    observed
      .slice(0, o.CATALOG_WIDE_EVIDENCE_LIMIT)
      .flatMap((product) => (byProduct.get(product.id) ?? []).slice(-1)),
  );
  return [catalogHit, ...perProduct];
}

async function alternativeHits(
  db: Database,
  workspaceId: string,
  snapshots: ShelfSnapshot[],
  auditId: string,
): Promise<DetectorHit[]> {
  const rule = rules[o.RULE_CITED_ALTERNATIVES]!;
  if (!rule.enabled) return [];
  const results: DetectorHit[] = [];
  for (const snapshot of snapshots) {
    if (snapshot.target_kind !== 'category' || snapshot.product_visibility !== 0) continue;
    const citations = await new WorkspaceScope(workspaceId)
      .selectFrom(db, 'citations')
      .innerJoin('response_analyses', 'response_analyses.id', 'citations.analysis_id')
      .innerJoin('audit_tasks', 'audit_tasks.id', 'response_analyses.task_id')
      .innerJoin(
        'audit_prompt_snapshots',
        'audit_prompt_snapshots.id',
        'audit_tasks.prompt_snapshot_id',
      )
      .innerJoin(
        'commerce_prompt_targets',
        'commerce_prompt_targets.prompt_id',
        'audit_prompt_snapshots.prompt_id',
      )
      .select('citations.analysis_id')
      .where('audit_tasks.audit_id', '=', auditId)
      .where('commerce_prompt_targets.target_kind', '=', 'category')
      .where('commerce_prompt_targets.target_id', '=', snapshot.target_id)
      .where('citations.classification', '=', 'third_party')
      .where(({ not }) => not(hiddenSource('citations')))
      .orderBy('citations.analysis_id')
      .orderBy('citations.ordinal')
      .execute();
    if (!citations.length) continue;
    results.push(
      commerceHit(
        rule.rule_id,
        { kind: 'category', category_id: snapshot.target_id },
        {
          category_id: snapshot.target_id,
          third_party_citation_count: citations.length,
          product_visibility: 0,
          audit_id: auditId,
        },
        [snapshot.id],
        [...new Set(citations.map((row) => row.analysis_id))],
      ),
    );
  }
  return results;
}

async function shelfHits(db: Database, scope: Scope, auditId: string | null) {
  if (auditId === null) return [];
  const snapshots = await new WorkspaceScope(scope.workspaceId)
    .selectFrom(db, 'commerce_shelf_snapshots')
    .select(['id', 'target_id', 'target_kind', 'product_visibility'])
    .where('project_id', '=', scope.projectId)
    .where('audit_id', '=', auditId)
    .where('successful_execution_count', '>', 0)
    .orderBy('id')
    .execute();
  return alternativeHits(db, scope.workspaceId, snapshots, auditId);
}

export async function commerceHits(
  db: Database,
  scope: Scope,
  auditId: string | null,
  asOf: Date,
): Promise<{ hits: DetectorHit[]; limitations: string[] }> {
  const products = await productMetricHits(db, scope, asOf);
  const hits = [
    ...products.hits,
    ...(await catalogFieldHits(db, scope)),
    ...(await shelfHits(db, scope, auditId)),
  ];
  hits.sort(
    (a, b) =>
      compareText(a.rule_id, b.rule_id) || compareText(targetKey(a.target), targetKey(b.target)),
  );
  return { hits, limitations: products.limitations };
}
