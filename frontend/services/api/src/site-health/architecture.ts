import { randomUUID } from 'node:crypto';
import { sql, type RawBuilder } from 'kysely';
import { readFactsOnce } from './facts-sql.ts';
import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import { timeOrderedId } from '../db/ids.ts';
import { record } from '../db/json.ts';
import { canonicalUrl } from './url-identity.ts';
import type { ArchitecturePage } from './architecture-model.ts';
import { architectureOf, type BuiltArchitecture } from './architecture-rules.ts';
import { landIssueCatalog, persistPageFacts, prepareIssueCatalog } from './issue-catalog.ts';
import { landIssueStates } from './issue-states.ts';
import { addArchitectureIssues } from './snapshot.ts';
import type { SiteTask } from '../queue/task-queue.ts';
import { computeOffThread } from '../workers/compute-thread.ts';
import {
  heldBySlot,
  inHeldTransaction,
  loadScope,
  runInTransaction,
  type Crawl,
  type SiteTaskContext,
} from './site-task.ts';

function string(value: unknown) {
  return typeof value === 'string' ? value : '';
}
function indexability(outcome: string): boolean | null {
  if (outcome === 'satisfied') return true;
  if (outcome === 'missing') return false;
  return null;
}
const placingBlocks = (blocks: RawBuilder<unknown>) => sql`(
  select jsonb_agg(placed.block order by placed.position)
  from (
    select blocks.position, jsonb_strip_nulls(jsonb_build_object(
      'breadcrumb_items', nullif(blocks.block->'breadcrumb_items', '[]'::jsonb),
      'is_part_of_url', nullif(blocks.block->'is_part_of_url', '""'::jsonb))) as block
    from jsonb_array_elements(case when jsonb_typeof(${blocks}) = 'array'
      then ${blocks} else '[]'::jsonb end) with ordinality as blocks(block, position)
  ) placed
  where placed.block <> '{}'::jsonb)`;
const architectureFacts = readFactsOnce(
  'artifact.normalized_facts',
  (facts) => sql`(
    select coalesce(jsonb_object_agg(fact.key, fact.value), '{}'::jsonb)
    from jsonb_each(jsonb_build_object(
      'title', ${facts}->'title',
      'meta_description', ${facts}->'meta_description',
      'canonical_declarations', ${facts}->'canonical_declarations',
      'canonical_url', ${facts}->'canonical_url',
      'extraction', ${facts}->'extraction',
      'structured_data', jsonb_build_object(
        'blocks', ${placingBlocks(sql`${facts}->'structured_data'->'blocks'`)}),
      'commerce', case when ${facts}->'commerce' ? 'breadcrumb_links'
        then jsonb_build_object('breadcrumb_links', ${facts}->'commerce'->'breadcrumb_links') end
    )) as fact
    where fact.value <> 'null'::jsonb)`,
);

async function architecturePages(db: Database, crawl: Crawl) {
  const rows = await db
    .selectFrom('site_page_analyses as analysis')
    .innerJoin('site_urls as url', 'url.id', 'analysis.site_url_id')
    .innerJoinLateral(
      (eb) =>
        eb
          .selectFrom('site_fetch_artifacts')
          .select(['id', 'workspace_id', 'final_url', 'normalized_facts', 'extractor_version'])
          .whereRef('site_fetch_artifacts.id', '=', 'analysis.artifact_id')
          .whereRef('site_fetch_artifacts.crawl_id', '=', 'analysis.crawl_id')
          .offset(0)
          .as('artifact'),
      (join) => join.onTrue(),
    )
    .innerJoin('site_page_link_metrics as metric', (join) =>
      join
        .onRef('metric.site_url_id', '=', 'analysis.site_url_id')
        .onRef('metric.crawl_id', '=', 'analysis.crawl_id'),
    )
    .select([
      'url.id',
      'url.normalized_url',
      'analysis.id as analysisId',
      sql<string>`coalesce(analysis.supersedes_analysis_id, analysis.id)`.as('ownerAnalysisId'),
      'analysis.page_kind',
      'analysis.source_evaluation_ids',
      'artifact.id as artifactId',
      'artifact.final_url',
      architectureFacts.as('normalized_facts'),
      'metric.id as metricId',
      'metric.reachable_from_home',
      'metric.inbound_count',
      'metric.outbound_count',
      'metric.main_content_outbound_count',
    ])
    .where('analysis.workspace_id', '=', crawl.workspace_id)
    .where('analysis.project_id', '=', crawl.project_id)
    .where('analysis.crawl_id', '=', crawl.id)
    .where('analysis.status', '=', 'completed')
    .where('analysis.is_current', '=', true)
    .where('analysis.analyzer_version', '=', crawl.analyzer_version)
    .where('url.workspace_id', '=', crawl.workspace_id)
    .where('url.project_id', '=', crawl.project_id)
    .where('artifact.workspace_id', '=', crawl.workspace_id)
    .where('artifact.extractor_version', '=', crawl.extractor_version)
    .where('metric.workspace_id', '=', crawl.workspace_id)
    .where('metric.project_id', '=', crawl.project_id)
    .where('metric.extractor_version', '=', crawl.extractor_version)
    .where('metric.formula_version', '=', policy.site_health.link_metrics.formula_version)
    .orderBy('url.normalized_url')
    .orderBy('url.id')
    .limit(policy.site_health.architecture.max_pages + 1)
    .execute();
  const selected = rows.slice(0, policy.site_health.architecture.max_pages);
  const owners = new Map(
    selected.flatMap((row) =>
      (row.source_evaluation_ids ?? []).map((id) => [id, row.ownerAnalysisId] as const),
    ),
  );
  const evaluations = owners.size
    ? await db
        .selectFrom('site_rule_evaluations')
        .select(['id', 'analysis_id', 'outcome'])
        .where('workspace_id', '=', crawl.workspace_id)
        .where('analysis_id', 'in', [...new Set(owners.values())])
        .where('id', 'in', [...owners.keys()])
        .where('rule_id', '=', 'technical.indexable')
        .execute()
    : [];
  const verdicts = new Map(
    evaluations
      .filter((row) => owners.get(row.id) === row.analysis_id)
      .map((row) => [row.analysis_id, indexability(row.outcome)]),
  );
  const pages: ArchitecturePage[] = selected.flatMap((row) => {
    const url = canonicalUrl(row.final_url || row.normalized_url) ?? '';
    if (!url) return [];
    const facts = record(row.normalized_facts);
    return [
      {
        id: row.id,
        analysisId: row.analysisId,
        artifactId: row.artifactId,
        metricId: row.metricId,
        url,
        title: string(facts.title),
        description: string(facts.meta_description),
        kind: row.page_kind,
        reachable: row.reachable_from_home,
        inbound: row.inbound_count,
        outbound: row.outbound_count,
        contentOutbound: row.main_content_outbound_count,
        indexable: verdicts.get(row.ownerAnalysisId) ?? null,
        facts,
      },
    ];
  });
  return {
    pages,
    capped: rows.length > selected.length,
    evaluationIds: evaluations
      .filter((row) => owners.get(row.id) === row.analysis_id)
      .map((row) => row.id),
  };
}
async function persistRules(
  db: Database,
  crawl: Crawl,
  architectureId: string,
  root: ArchitecturePage,
  pages: ArchitecturePage[],
  evaluations: BuiltArchitecture['evaluations'],
) {
  const versions = policy.site_health.versions;
  for (const evaluation of evaluations) {
    const { rule } = evaluation;
    const now = new Date();
    const row = await db
      .insertInto('site_rule_evaluations')
      .values({
        id: timeOrderedId(),
        workspace_id: crawl.workspace_id,
        analysis_id: root.analysisId,
        source_artifact_id: root.artifactId,
        source_architecture_id: architectureId,
        rule_id: rule.rule_id,
        rule_version: rule.rule_version,
        dimension: rule.dimension,
        category: rule.category,
        severity: rule.severity,
        finding_class: rule.finding_class,
        scope: rule.scope,
        weight: rule.weight,
        outcome: evaluation.outcome,
        display_applicability: true,
        score_applicability: false,
        reason_code: evaluation.reason,
        score_roles: [],
        readiness_dimension: '',
        readiness_weight: 0,
        evidence: JSON.stringify(evaluation.evidence),
        supporting_artifact_ids: pages.map((page) => page.artifactId),
        extractor_version: crawl.extractor_version || versions.extractor,
        analyzer_version: crawl.analyzer_version || versions.analyzer,
        created_at: now,
      })
      .onConflict((conflict) => conflict.constraint('uq_site_rule_evaluation').doNothing())
      .returning('id')
      .executeTakeFirst();
    if (!row || evaluation.outcome !== 'missing' || rule.finding_class === 'diagnostic') continue;
    await db
      .insertInto('site_issues')
      .values({
        id: timeOrderedId(),
        workspace_id: crawl.workspace_id,
        project_id: crawl.project_id,
        crawl_id: crawl.id,
        site_url_id: root.id,
        analysis_id: root.analysisId,
        evaluation_id: row.id,
        source_artifact_id: root.artifactId,
        rule_id: rule.rule_id,
        dimension: rule.dimension,
        category: rule.category,
        severity: rule.severity,
        evidence: JSON.stringify(evaluation.evidence),
        description: rule.description,
        remediation: rule.remediation,
        analyzer_version: crawl.analyzer_version || versions.analyzer,
        rule_version: rule.rule_version,
        is_current: true,
        created_at: now,
      })
      .execute();
  }
}
type ArchitectureInput = Readonly<{
  snapshotId: string;
  coverage: string;
  profile: { id: string; business_context: unknown } | undefined;
  root: ArchitecturePage;
  pages: ArchitecturePage[];
  evaluationIds: string[];
}>;

async function architectureInput(db: Database, crawl: Crawl): Promise<ArchitectureInput | null> {
  const snapshot = await db
    .selectFrom('site_health_snapshots')
    .select(['id', 'coverage_state'])
    .where('workspace_id', '=', crawl.workspace_id)
    .where('project_id', '=', crawl.project_id)
    .where('crawl_id', '=', crawl.id)
    .executeTakeFirst();
  if (!snapshot) return null;
  const { pages, evaluationIds, capped } = await architecturePages(db, crawl);
  const root = pages.find((page) => page.kind === 'homepage') ?? pages[0];
  if (!root) return null;
  const profile = await db
    .selectFrom('brand_profiles')
    .select(['id', 'business_context'])
    .where('workspace_id', '=', crawl.workspace_id)
    .where('project_id', '=', crawl.project_id)
    .executeTakeFirst();
  const coverage = capped ? 'partial' : snapshot.coverage_state;
  return { snapshotId: snapshot.id, coverage, profile, root, pages, evaluationIds };
}

const architectureKey = (crawl: Crawl) => {
  const versions = policy.site_health.versions;
  return {
    crawl_id: crawl.id,
    extractor_version: crawl.extractor_version || versions.extractor,
    analyzer_version: crawl.analyzer_version || versions.analyzer,
    rule_version: crawl.rule_catalog_version || versions.rules,
    architecture_formula_version: versions.architecture,
    archetype_policy_version: versions.archetype,
  };
};

async function architectureLanded(db: Database, crawl: Crawl) {
  const row = await db
    .selectFrom('site_observed_architectures')
    .select('id')
    .where('workspace_id', '=', crawl.workspace_id)
    .where((eb) => eb.and(architectureKey(crawl)))
    .executeTakeFirst();
  return row !== undefined;
}

async function persistArchitecture(
  db: Database,
  crawl: Crawl,
  { input, built: { model, evaluations } }: { input: ArchitectureInput; built: BuiltArchitecture },
) {
  const { pages, coverage, profile } = input;
  const row = await db
    .insertInto('site_observed_architectures')
    .values({
      id: randomUUID(),
      workspace_id: crawl.workspace_id,
      project_id: crawl.project_id,
      source_snapshot_id: input.snapshotId,
      source_brand_profile_id: profile?.id ?? null,
      coverage_state: coverage,
      page_count: model.hierarchy.length,
      page_kinds: JSON.stringify(model.page_kinds),
      internal_linking: JSON.stringify(model.internal_linking),
      hierarchy: JSON.stringify(model.hierarchy),
      archetype: JSON.stringify(model.archetype),
      source_analysis_ids: pages.map((page) => page.analysisId),
      source_artifact_ids: pages.map((page) => page.artifactId),
      source_evaluation_ids: input.evaluationIds,
      source_link_metric_ids: pages.map((page) => page.metricId),
      ...architectureKey(crawl),
      created_at: new Date(),
    })
    .onConflict((conflict) => conflict.constraint('uq_site_observed_architecture').doNothing())
    .returning('id')
    .executeTakeFirst();
  if (!row) return;
  await persistRules(db, crawl, row.id, input.root, pages, evaluations);
  await addArchitectureIssues(db, crawl);
  await landIssueStates(db, crawl, [input.root.id]);
}

async function landArchitecture(ctx: SiteTaskContext, claimed: SiteTask, crawl: Crawl) {
  const input = await architectureInput(ctx.db, crawl);
  const built = input && (await buildOf(ctx, input));
  if (!input || !built) return false;
  await inHeldTransaction(ctx, claimed, (trx, held) =>
    persistArchitecture(trx, held.crawl, { input, built }),
  );
  return true;
}

export async function runArchitecture(ctx: SiteTaskContext, claimed: SiteTask) {
  ctx.signal.throwIfAborted();
  const scope = await loadScope(ctx.db, claimed);
  if (!scope || !heldBySlot(scope.task, claimed, ctx.owner)) return;
  const landed =
    (await architectureLanded(ctx.db, scope.crawl)) ||
    (await landArchitecture(ctx, claimed, scope.crawl));
  const catalog = landed ? await prepareIssueCatalog(ctx.db, scope.crawl) : null;
  await runInTransaction(ctx, claimed, async (trx, crawl) => {
    if (!catalog) return;
    await landIssueCatalog(trx, crawl, catalog);
    await persistPageFacts(trx, crawl);
  });
}

function buildOf(ctx: SiteTaskContext, input: ArchitectureInput) {
  const { memoryMb, offThreadPages } = ctx.settings.architecture;
  const build = {
    pages: input.pages,
    coverage: input.coverage,
    context: input.profile?.business_context,
  };
  return input.pages.length < offThreadPages
    ? Promise.resolve(architectureOf(build))
    : computeOffThread<BuiltArchitecture>(
        new URL('./architecture-thread.ts', import.meta.url),
        build,
        { memoryMb, timeoutMs: ctx.settings.compute.timeoutMs, signal: ctx.signal },
      );
}
