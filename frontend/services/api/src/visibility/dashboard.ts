import { auditStatusSchema } from '@citeladder/contracts/audits';
import type { visibilitySchema } from '@citeladder/contracts/visibility';
import { sql } from 'kysely';
import type { z } from 'zod';

import { frozenComparisonKey } from '../analysis/comparison.ts';
import { modelProvenanceFor } from '../analysis/provenance.ts';
import { withKnownSources } from '../analysis/unresolved-sources.ts';
import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { wireUtc, wireUtcOf, utcText, utcTextOf } from '../db/timestamps.ts';
import { epochMicros, fromEpochMicros, toUtc, type ParsedDatetime } from '../http/datetimes.ts';
import { compareText } from '../text-order.ts';
import { firstOf, groupBy, isNonEmpty, lastOf, type NonEmpty } from '../lists.ts';
import {
  applyRankingComparison,
  compareSelection,
  competitorGaps,
  emptyComparison,
  type VisibilityComparison,
} from './comparison.ts';
import {
  brandWins,
  citationTotals,
  cohortMetrics,
  engineMetrics,
  isComplete,
  measurementCounts,
  metricCount,
  metricNumber,
  metricObject,
  observedRate,
  promptPerformance,
  rankingRows,
  sameSources,
  type MeasurementCounts,
  type Metrics,
  type RankingRow,
} from './metrics.ts';
import { applyIdentities, brandIdentities } from './brand-identities.ts';
import {
  engineSnapshots,
  loadMeasuredRuns,
  marketOf,
  selectedScore,
  trendSource,
  type MeasuredRun,
  type RunScope,
  type TrendSource,
} from './runs.ts';
import {
  AnalysisNotFoundError,
  authorizedSelection,
  latestBrandRunId,
  observedAt,
  selectedRuns,
  TrendQueryError,
  validateCohort,
  validateEngineAndRange,
  type RunSelection,
} from './selection.ts';
import { segmentBlock, segmented } from './segments.ts';
import { foldBucket, type TrendPoint } from './trend-folding.ts';
import { frozenSettings } from '../audits/audit-row.ts';

const visibility = policy.visibility;

export type VisibilityResponse = z.input<typeof visibilitySchema>;
type EngineRow = VisibilityResponse['per_engine'][number];

export type DashboardQuery = {
  auditId: string | null;
  logicalEngine: string | null;
  baselineId: string | null;
  selectionMode: 'latest' | 'run' | 'range';
  fromAt: ParsedDatetime | null;
  toAt: ParsedDatetime | null;
  configurationKey: string | null;
  cohort: string;
};

function validateDashboardQuery(
  query: Pick<
    DashboardQuery,
    'auditId' | 'logicalEngine' | 'selectionMode' | 'fromAt' | 'toAt' | 'cohort'
  >,
): void {
  validateEngineAndRange(query);
  validateCohort(query.cohort);
  if (query.selectionMode === 'run' && query.auditId === null) {
    throw new TrendQueryError('A specific run selection requires audit_id');
  }
}

export async function getVisibility(
  db: Database,
  requested: RunScope,
  query: DashboardQuery,
): Promise<VisibilityResponse> {
  validateDashboardQuery(query);
  if (query.selectionMode === 'range') return rangeVisibility(db, requested, query);
  const run = await selectedRun(db, requested, query.auditId);
  const scope = { ...requested, marketId: run.marketId };
  const view = runView(scope, run, query, await brandIdentities(db, scope));
  const [comparison, gaps] = await Promise.all([
    compareRun(db, { scope, run, metrics: view.metrics, query }),
    competitorGaps(db, {
      workspaceId: scope.workspaceId,
      auditIds: [run.auditId],
      cohort: query.cohort,
      engine: query.logicalEngine,
      topicId: scope.topicId,
      persona: scope.persona,
    }),
  ]);
  applyRankingComparison(view.response.rankings, comparison, gaps);
  return { ...view.response, comparison };
}

export async function getRunVisibility(
  db: Database,
  scope: RunScope,
  auditId: string,
  cohort: string,
): Promise<VisibilityResponse & { rankings: RankingRow[] }> {
  const { views } = await getRunViews(db, scope, { auditIds: [auditId], cohort, compare: false });
  return firstOf(views, 'the requested run view');
}

export async function getRunViews(
  db: Database,
  scope: RunScope,
  {
    auditIds,
    cohort,
    compare,
  }: Readonly<{ auditIds: readonly string[]; cohort: string; compare: boolean }>,
): Promise<{
  views: (VisibilityResponse & { rankings: RankingRow[] })[];
  comparison: VisibilityComparison | null;
}> {
  validateCohort(cohort);
  const [runs, identities] = await Promise.all([
    Promise.all(auditIds.map((auditId) => selectedRun(db, scope, auditId))),
    brandIdentities(db, scope),
  ]);
  const views = runs.map(
    (run) =>
      runView(scope, run, { auditId: run.auditId, logicalEngine: null, cohort }, identities)
        .response,
  );
  const [first] = runs;
  if (!compare || !first) return { views, comparison: null };
  const query = { logicalEngine: null, cohort, baselineId: null };
  const comparison = await compareRun(db, {
    scope: { ...scope, marketId: first.marketId },
    run: first,
    metrics: selectedMetrics(first, query),
    query,
  });
  return { views, comparison };
}

export type ResolvedRuns = {
  auditId: string | null;
  auditIds: string[] | null;
  baselineAuditIds: string[] | null;
};

const comparableRuns = (comparison: VisibilityComparison) =>
  comparison.status === 'comparable' ? comparison.baseline_audit_ids : null;

export async function resolvedRuns(
  db: Database,
  requested: RunScope,
  query: DashboardQuery & { compare: boolean },
): Promise<ResolvedRuns> {
  validateDashboardQuery(query);
  if (query.selectionMode === 'range') {
    const range = await rangeSelection(db, requested, query);
    return {
      auditId: null,
      auditIds: range.sources.map((source) => source.auditId),
      baselineAuditIds: query.compare ? comparableRuns(await range.compare()) : null,
    };
  }
  const run = await selectedRun(db, requested, query.auditId);
  const scope = { ...requested, marketId: run.marketId };
  const baselineAuditIds = query.compare
    ? comparableRuns(
        await compareRun(db, { scope, run, metrics: selectedMetrics(run, query), query }),
      )
    : null;
  return { auditId: run.auditId, auditIds: null, baselineAuditIds };
}

function compareRun(
  db: Database,
  {
    scope,
    run,
    metrics,
    query,
  }: Readonly<{
    scope: RunScope;
    run: SelectedRun;
    metrics: Metrics;
    query: Pick<DashboardQuery, 'cohort' | 'logicalEngine' | 'baselineId'>;
  }>,
): Promise<VisibilityComparison> {
  return compareSelection(
    db,
    scope,
    {
      auditId: run.auditId,
      workspaceId: scope.workspaceId,
      configuration: run.configuration,
      completedAt: run.completedAt,
      analyzerVersion: run.analyzerVersion,
      scoringRuleVersion: run.scoringRuleVersion,
      metrics,
    },
    { cohort: query.cohort, engine: query.logicalEngine, baselineId: query.baselineId },
  );
}

function selectedMetrics(
  run: Pick<SelectedRun, 'metrics'>,
  query: Pick<DashboardQuery, 'logicalEngine' | 'cohort'>,
): Metrics {
  const cohort = cohortMetrics(run.metrics, query.cohort);
  return query.logicalEngine === null ? cohort : engineMetrics(cohort, query.logicalEngine);
}

type SelectedRun = Omit<MeasuredRun, 'completedAt'> & { completedAt: string | null };

const brandRuns = (db: Database, scope: RunScope) =>
  db
    .selectFrom('audits')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('audit_scope', '=', visibility.brand_audit_scope);

async function latestDashboardRunId(db: Database, scope: RunScope): Promise<string> {
  const latest = await latestBrandRunId(db, { ...scope, marketId: marketOf(scope) });
  if (latest === null)
    throw new AnalysisNotFoundError('No completed audit for project', 'not_measured');
  return latest;
}

export async function scopedSelection(
  db: Database,
  selection: RunSelection,
): Promise<RunSelection> {
  const scoped = await authorizedSelection(db, selection);
  if (scoped.auditId || scoped.auditIds?.length || scoped.fromAt || scoped.toAt) return scoped;
  return { ...scoped, auditId: await latestDashboardRunId(db, scoped) };
}

export async function windowSelection(
  db: Database,
  selection: RunSelection,
): Promise<RunSelection> {
  const scoped = await scopedSelection(db, selection);
  if (scoped.auditId !== null || scoped.auditIds?.length) return scoped;
  const runs = await selectedRuns(db, scoped)
    .select('audit.id')
    .orderBy(observedAt, 'desc')
    .orderBy('audit.id', 'desc')
    .limit(visibility.selection_max_runs + 1)
    .execute();
  if (runs.length > visibility.selection_max_runs)
    throw new TrendQueryError(
      `Select a narrower period: at most ${visibility.selection_max_runs} runs per selection`,
    );
  return { ...scoped, auditIds: runs.map((run) => run.id) };
}

export async function selectedRun(
  db: Database,
  scope: RunScope,
  auditId: string | null,
): Promise<SelectedRun & { marketId: string | null }> {
  const selectedId = auditId ?? (await latestDashboardRunId(db, scope));
  const audit = await brandRuns(db, scope)
    .select([
      'id',
      'status',
      frozenSettings(),
      'market_id',
      utcTextOf(sql.ref('created_at')).as('created_at'),
      utcText(sql.ref('completed_at')).as('completed_at'),
    ])
    .where('id', '=', selectedId)
    .executeTakeFirst();
  if (audit === undefined) throw new AnalysisNotFoundError('Audit not found');
  const stored = await db
    .selectFrom('metric_snapshots')
    .select([
      'id',
      'audit_id',
      'analyzer_version',
      'scoring_rule_version',
      'visibility_score',
      'metrics',
      utcTextOf(sql.ref('created_at')).as('created_at'),
    ])
    .where('audit_id', '=', audit.id)
    .where('workspace_id', '=', scope.workspaceId)
    .execute();
  const [snapshot] = await withKnownSources(db, scope, stored);
  if (snapshot === undefined)
    throw new AnalysisNotFoundError('Metrics not available for audit', 'metrics_pending');
  const measured = segmented(scope)
    ? await segmentBlock(db, { ...scope, auditId: audit.id })
    : snapshot;
  const routes = await engineSnapshots(db, scope.workspaceId, [audit.id]);
  return {
    snapshotId: measured.id,
    auditId: audit.id,
    auditStatus: audit.status,
    analyzerVersion: snapshot.analyzer_version,
    scoringRuleVersion: snapshot.scoring_rule_version,
    visibilityScore: measured.visibility_score,
    metrics: measured.metrics,
    snapshotCreatedAt: snapshot.created_at,
    configuration: audit.configuration,
    createdAt: audit.created_at,
    completedAt: audit.completed_at,
    marketId: audit.market_id,
    provenance: modelProvenanceFor(routes.get(audit.id) ?? [], audit.configuration),
  };
}

function engineRow(engine: string, metrics: Metrics): EngineRow {
  return {
    logical_engine: engine,
    total_completed: metricCount(metrics.total_completed),
    brand_mention_rate: observedRate(metrics, 'brand_mention_rate'),
    owned_citation_rate: observedRate(metrics, 'owned_citation_rate'),
    counts: measurementCounts(metrics),
    search_use_rate: metricNumber(metrics.search_use_rate),
    visibility_score: promptPerformance(metrics),
    ...brandWins(metrics),
  };
}

function engineRows(metrics: Metrics): EngineRow[] {
  return Object.entries(metricObject(metrics.per_engine))
    .sort(([left], [right]) => compareText(left, right))
    .map(([engine, aggregate]) => engineRow(engine, metricObject(aggregate)));
}

function runView(
  scope: RunScope,
  run: SelectedRun,
  query: Pick<DashboardQuery, 'auditId' | 'logicalEngine' | 'cohort'>,
  identities: Awaited<ReturnType<typeof brandIdentities>>,
): { metrics: Metrics; response: VisibilityResponse & { rankings: RankingRow[] } } {
  const engine = query.logicalEngine;
  const metrics = selectedMetrics(run, query);
  const rankings = rankingRows(metrics);
  applyIdentities(rankings, identities);
  const counts = measurementCounts(metrics);
  return {
    metrics,
    response: {
      project_id: scope.projectId,
      audit_id: run.auditId,
      audit_status: auditStatusSchema.parse(run.auditStatus),
      selection_mode: query.auditId ? 'run' : 'latest',
      source_audit_ids: [run.auditId],
      configuration_groups: {},
      from_at: null,
      to_at: null,
      analyzer_version: run.analyzerVersion,
      scoring_rule_version: run.scoringRuleVersion,
      cohort: query.cohort as VisibilityResponse['cohort'],
      coverage: Object.fromEntries(
        Object.entries(metricObject(metrics.coverage)).map(([key, value]) => [
          key,
          metricNumber(value),
        ]),
      ),
      total_completed: counts.responses,
      total_failed: counts.failed ?? null,
      visibility_score: selectedScore(run.visibilityScore, metrics, query.cohort, engine),
      visibility_rate: observedRate(metrics, 'brand_mention_rate'),
      owned_citation_rate: observedRate(metrics, 'owned_citation_rate'),
      prompt_performance_score: promptPerformance(metrics),
      counts,
      comparison_key: frozenComparisonKey(run.configuration, engine),
      comparison: emptyComparison(),
      model_provenance: run.provenance,
      rankings,
      per_engine: engine === null ? engineRows(metrics) : [engineRow(engine, metrics)],
      avg_position: metricNumber(metrics.avg_position),
      citation_totals: citationTotals(metrics),
      created_at: wireUtc(run.snapshotCreatedAt),
    },
  };
}

function configurationGroup(source: TrendSource): string {
  return `${source.comparisonKey || source.auditId}:${source.analyzerVersion}:${source.scoringRuleVersion}`;
}

const runsWholeSet = (sources: readonly TrendSource[]) => sources.some((source) => source.wholeSet);

async function rangeSources(
  db: Database,
  scope: RunScope,
  {
    logicalEngine,
    cohort,
    ...window
  }: Pick<DashboardQuery, 'logicalEngine' | 'cohort'> & {
    fromAt: ParsedDatetime | null;
    toAt: ParsedDatetime;
  },
): Promise<TrendSource[] | null> {
  const pages: TrendSource[][] = [];
  let runs = 0;
  const newest = visibility.range_page_runs;
  let olderThan: string | undefined;
  for (;;) {
    const page = await loadMeasuredRuns(db, scope, { ...window, newest, olderThan }); // NOSONAR
    runs += page.length;
    if (runs > visibility.range_max_runs) return null;
    pages.push(
      page
        .map((run) => trendSource(run, logicalEngine, cohort))
        .filter((source) => source !== null),
    );
    if (page.length < newest) return pages.toReversed().flat();
    olderThan = page[0]?.auditId;
  }
}

function rangeGroups(
  measured: readonly TrendSource[] | null,
  query: Pick<DashboardQuery, 'configurationKey'>,
): {
  groups: Map<string, NonEmpty<TrendSource>>;
  key: string;
  sources: NonEmpty<TrendSource>;
} {
  if (measured === null)
    throw new TrendQueryError(
      `Select a narrower period: at most ${visibility.range_max_runs} runs per period`,
    );
  const groups = groupBy(measured, configurationGroup);
  if (groups.size === 0)
    throw new AnalysisNotFoundError('No measurements in the selected period', 'not_measured');
  let key = query.configurationKey;
  if (key === null) {
    let latest: TrendSource | null = null;
    const anyWholeSet = runsWholeSet([...groups.values()].flat());
    for (const [group, sources] of groups) {
      if (anyWholeSet && !runsWholeSet(sources)) continue;
      const last = lastOf(sources);
      if (latest === null || last.completedAt > latest.completedAt) {
        key = group;
        latest = last;
      }
    }
  }
  const sources = groups.get(key!);
  if (sources === undefined) {
    throw new TrendQueryError('Configuration is not present in the selected period');
  }
  if (sources.length > visibility.selection_max_runs) {
    throw new TrendQueryError(
      `Select a narrower period: at most ${visibility.selection_max_runs} runs per selection`,
    );
  }
  return { groups, key: key!, sources };
}

function rangeEngines(
  runs: readonly MeasuredRun[],
  sources: readonly TrendSource[],
  query: DashboardQuery,
): EngineRow[] {
  const engines = [
    ...new Set(
      sources.flatMap((source) => source.modelProvenance.map((item) => item.logical_engine)),
    ),
  ].sort(compareText);
  return engines
    .filter((engine) => query.logicalEngine === null || engine === query.logicalEngine)
    .map((engine) => {
      const engineSources = runs
        .map((run) => trendSource(run, engine, query.cohort))
        .filter((source) => source !== null);
      if (!isNonEmpty(engineSources)) {
        return {
          logical_engine: engine,
          total_completed: 0,
          brand_mention_rate: null,
          owned_citation_rate: null,
          search_use_rate: null,
          visibility_score: null,
          counts: unavailableCounts(),
        };
      }
      const point = foldBucket(lastOf(engineSources).completedAt, engineSources);
      const brand = point.rankings.find((row) => row.is_brand);
      return {
        win_count: brand?.win_count ?? null,
        win_answers: brand?.win_answers ?? null,
        win_rate: brand?.win_rate ?? null,
        logical_engine: engine,
        total_completed: point.counts!.responses,
        counts: point.counts,
        brand_mention_rate: point.visibility_rate ?? null,
        owned_citation_rate: point.owned_citation_rate,
        search_use_rate: null,
        visibility_score: null,
      };
    });
}

function unavailableCounts(): MeasurementCounts {
  return {
    state: 'unavailable',
    responses: 0,
    brand_responses: null,
    owned_citation_responses: null,
    entity_presences: null,
    expected: null,
    failed: null,
    not_run: null,
  };
}

async function comparePeriod(
  db: Database,
  scope: RunScope,
  sources: NonEmpty<TrendSource>,
  point: TrendPoint,
  query: DashboardQuery,
  selected: { fromAt: ParsedDatetime; toAt: ParsedDatetime },
): Promise<VisibilityComparison> {
  const reference = sources[0];
  if (!reference.comparisonKey) return emptyComparison();
  const from = epochMicros(selected.fromAt);
  const baselineStart = fromEpochMicros(from - (epochMicros(selected.toAt) - from));
  const { logicalEngine, cohort } = query;
  const earlier = { fromAt: baselineStart, toAt: fromEpochMicros(from - 1n) };
  const measured = await rangeSources(db, scope, { logicalEngine, cohort, ...earlier });
  if (measured === null) return emptyComparison({ status: 'too_many_runs' });
  const before = measured.filter(
    (source) =>
      source.comparisonKey === reference.comparisonKey &&
      source.analyzerVersion === reference.analyzerVersion &&
      source.scoringRuleVersion === reference.scoringRuleVersion,
  );
  if (!isNonEmpty(before)) return emptyComparison();
  const previous = foldBucket(lastOf(before).completedAt, before);
  const result = emptyComparison({
    status: 'comparable',
    baseline_at: wireUtcOf(baselineStart),
    baseline_counts: previous.counts,
    baseline_audit_ids: before.map((source) => source.auditId),
    current_counts: point.counts,
    rankings: previous.rankings.map(asRankingRow),
  });
  if (!(isComplete(previous.counts!) && isComplete(point.counts!))) {
    return { ...result, status: 'partial_coverage' };
  }
  const delta = (after: number | null | undefined, baseline: number | null | undefined) =>
    after != null && baseline != null ? (after - baseline) * 100 : null;
  return {
    ...result,
    deltas: {
      visibility: delta(point.visibility_rate, previous.visibility_rate),
      sov: delta(point.sov.mention, previous.sov.mention),
      owned_citation: sameSources(point.counts, previous.counts)
        ? delta(point.owned_citation_rate, previous.owned_citation_rate)
        : null,
    },
  };
}

function asRankingRow(row: TrendPoint['rankings'][number]): RankingRow {
  return {
    visibility_delta: null,
    gap_count: null,
    matched_visibility_rate: null,
    matched_visibility_delta: null,
    matched_response_count: null,
    ...row,
  };
}

function rangeWindow(query: Pick<DashboardQuery, 'fromAt' | 'toAt'>) {
  const fromAt = query.fromAt && toUtc(query.fromAt);
  const toAt = query.toAt ? toUtc(query.toAt) : fromEpochMicros(BigInt(Date.now()) * 1000n);
  if (fromAt && epochMicros(fromAt) > epochMicros(toAt)) {
    throw new TrendQueryError("'from' must not be after 'to'");
  }
  return { fromAt, toAt };
}

const runsOf = (db: Database, scope: RunScope, sources: readonly TrendSource[]) =>
  loadMeasuredRuns(db, scope, {
    fromAt: null,
    toAt: null,
    auditIds: sources.map((source) => source.auditId),
  });

export async function selectionRuns(
  db: Database,
  requested: RunScope,
  query: Omit<DashboardQuery, 'baselineId'>,
): Promise<MeasuredRun[]> {
  validateDashboardQuery(query);
  const scope = { ...requested, topicId: null };
  if (query.selectionMode === 'range') {
    const { logicalEngine, cohort } = query;
    const window = { logicalEngine, cohort, ...rangeWindow(query) };
    const measured = await rangeSources(db, scope, window);
    return runsOf(db, scope, rangeGroups(measured, query).sources);
  }
  const run = await selectedRun(db, scope, query.auditId);
  return loadMeasuredRuns(
    db,
    { ...scope, marketId: run.marketId },
    { fromAt: null, toAt: null, auditId: run.auditId },
  );
}

async function rangeSelection(db: Database, scope: RunScope, query: DashboardQuery) {
  const { fromAt, toAt } = rangeWindow(query);
  const { logicalEngine, cohort } = query;
  const measured = await rangeSources(db, scope, { logicalEngine, cohort, fromAt, toAt });
  const { groups, key, sources } = rangeGroups(measured, query);
  const point = foldBucket(lastOf(sources).completedAt, sources);
  const compare = () =>
    fromAt
      ? comparePeriod(db, scope, sources, point, query, { fromAt, toAt })
      : Promise.resolve(emptyComparison());
  return { fromAt, toAt, groups, key, sources, point, compare };
}

async function rangeVisibility(
  db: Database,
  scope: RunScope,
  query: DashboardQuery,
): Promise<VisibilityResponse> {
  const { fromAt, toAt, groups, key, sources, point, compare } = await rangeSelection(
    db,
    scope,
    query,
  );
  const runs = await runsOf(db, scope, sources);
  if (!isNonEmpty(runs)) throw new Error('Expected the runs of the selected period');
  const last = lastOf(runs);
  const identities = await brandIdentities(db, scope);
  const { response } = runView(scope, last, { ...query, auditId: last.auditId }, identities);
  const counts = point.counts!;
  const rankings = point.rankings.map(asRankingRow);
  applyIdentities(rankings, identities);
  const comparison = await compare();
  const sourceAuditIds = sources.map((source) => source.auditId);
  const gaps = await competitorGaps(db, {
    workspaceId: scope.workspaceId,
    auditIds: sourceAuditIds,
    cohort: query.cohort,
    engine: query.logicalEngine,
    topicId: scope.topicId,
    persona: scope.persona,
  });
  applyRankingComparison(rankings, comparison, gaps);
  return {
    ...response,
    selection_mode: 'range',
    source_audit_ids: sourceAuditIds,
    configuration_groups: Object.fromEntries(
      [...groups].map(([group, items]) => [group, items.length]),
    ),
    comparison_key: key,
    from_at: fromAt && wireUtcOf(fromAt),
    to_at: wireUtcOf(toAt),
    counts,
    total_completed: counts.responses,
    total_failed: counts.failed ?? null,
    coverage: {
      requested: counts.expected,
      completed: counts.responses,
      failed: counts.failed,
      not_run: counts.not_run,
      rate: counts.expected ? counts.responses / counts.expected : null,
    },
    visibility_rate: point.visibility_rate ?? null,
    owned_citation_rate: point.owned_citation_rate,
    prompt_performance_score: null,
    visibility_score: null,
    avg_position: point.avg_position ?? null,
    model_provenance: point.model_provenance ?? [],
    citation_totals: undefined,
    rankings,
    per_engine: rangeEngines(runs, sources, query),
    comparison,
  };
}
