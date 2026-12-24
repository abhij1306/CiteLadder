import { sql } from 'kysely';
import type { Database } from '../db/database.ts';
import { WorkspaceScope } from '../db/workspace-scope.ts';
import { isoDateText } from '../db/timestamps.ts';
import { policy } from '../config.ts';
import { addDays } from '../calendar-days.ts';
import { numberOrNull } from '../traffic/accumulators.ts';
import { record, strings } from '../db/json.ts';
import { readFactsOnce } from '../site-health/facts-sql.ts';
import { chunksOf } from '../lists.ts';
import { classifyProjectQueries } from './classification.ts';
import { unique, type QueryInput, type SearchInput } from './projection.ts';
import { canonicalHash } from '../canonical-json.ts';
import { partitionEpoch } from '../integrations/partitions.ts';
import type { DemandScope } from './query-evidence.ts';
import { compareText, scalarText } from '../text-order.ts';

export async function trafficSource(db: Database, scope: DemandScope) {
  const workspace = new WorkspaceScope(scope.workspaceId);
  const snapshot = await workspace
    .selectFrom(db, 'traffic_snapshots')
    .selectAll()
    .where('project_id', '=', scope.projectId)
    .where('window_start', '=', sql<Date>`${scope.windowStart}::date`)
    .where('window_end', '=', sql<Date>`${scope.windowEnd}::date`)
    .where('granularity', '=', 'day')
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .executeTakeFirst();
  const inputs: SearchInput[] = [];
  if (snapshot) {
    const queries = await workspace
      .selectFrom(db, 'traffic_query_stats')
      .selectAll()
      .where('project_id', '=', scope.projectId)
      .where('snapshot_id', '=', snapshot.id)
      .execute();
    const pages = await workspace
      .selectFrom(db, 'traffic_page_stats')
      .selectAll()
      .where('project_id', '=', scope.projectId)
      .where('snapshot_id', '=', snapshot.id)
      .execute();
    for (const r of [
      ...queries.map((r) => ({ ...r, target_kind: 'query', target: r.normalized_query })),
      ...pages.map((r) => ({ ...r, target_kind: 'page', target: r.canonical_url })),
    ]) {
      const metrics = record(r.metrics),
        impressions = numberOrNull(metrics.impressions),
        clicks = numberOrNull(metrics.clicks);
      if (impressions !== null && clicks !== null)
        inputs.push({
          source_metric_row_ids: strings(r.source_metric_row_ids),
          source_artifact_ids: strings(r.source_artifact_ids),
          target_kind: r.target_kind,
          target: r.target,
          impressions: Math.trunc(impressions),
          clicks: Math.trunc(clicks),
          position: numberOrNull(metrics.position),
        });
    }
  }
  const material = {
    window: [scope.windowStart, scope.windowEnd],
    traffic_snapshot_id: snapshot?.id ?? null,
    metric_ids: unique(inputs.flatMap((r) => r.source_metric_row_ids)),
    analyzer_version: policy.demand.DEMAND_ANALYZER_VERSION,
    formula_version: policy.demand.DEMAND_FORMULA_VERSION,
  };
  return { snapshot, inputs, material };
}

const PAGE_BATCH = 100;

async function pageContent(db: Database, scope: DemandScope, ids: readonly string[]) {
  const pages = new Map<
    string,
    { analysis_id: string; artifact_id: string; title: string; h1: string[]; primary: string }
  >();
  for (const batch of chunksOf(ids, PAGE_BATCH)) {
    const rows = await db // NOSONAR
      .selectFrom(
        db
          .selectFrom('site_page_analyses as a')
          .innerJoin('site_fetch_artifacts as f', 'f.id', 'a.artifact_id')
          .select([
            'a.site_url_id',
            'a.id as analysis_id',
            'f.id as artifact_id',
            'f.normalized_facts',
          ])
          .where('a.workspace_id', '=', scope.workspaceId)
          .where('a.project_id', '=', scope.projectId)
          .where('f.workspace_id', '=', scope.workspaceId)
          .where('a.site_url_id', 'in', batch)
          .where('a.status', '=', 'completed')
          .where('a.created_at', '>=', new Date(`${scope.windowStart}T00:00:00Z`))
          .where('a.created_at', '<', new Date(`${addDays(scope.windowEnd, 1)}T00:00:00Z`))
          .distinctOn('a.site_url_id')
          .orderBy('a.site_url_id')
          .orderBy('a.created_at', 'desc')
          .orderBy('a.id', 'desc')
          .as('page'),
      )
      .select([
        'page.site_url_id',
        'page.analysis_id',
        'page.artifact_id',
        readFactsOnce(
          'page.normalized_facts',
          (facts) => sql<unknown>`jsonb_build_object('title', ${facts}->'title',
            'h1', ${facts}->'headings'->'h1_texts', 'primary', ${facts}->'primary_content_text')`,
        ).as('content'),
      ])
      .execute();
    for (const row of rows) {
      const content = record(row.content);
      pages.set(row.site_url_id, {
        analysis_id: row.analysis_id,
        artifact_id: row.artifact_id,
        title: scalarText(content.title ?? ''),
        h1: strings(content.h1),
        primary: scalarText(content.primary ?? ''),
      });
    }
  }
  return pages;
}

export async function queryDetectorInputs(
  db: Database,
  scope: DemandScope,
  snapshotId: string,
): Promise<QueryInput[]> {
  const rows = await new WorkspaceScope(scope.workspaceId)
    .selectFrom(db, 'query_evidence_rows')
    .selectAll()
    .select(isoDateText(sql.ref('date')).as('day'))
    .where('project_id', '=', scope.projectId)
    .where('snapshot_id', '=', snapshotId)
    .orderBy('date')
    .orderBy('id')
    .execute();
  const byPage = await pageContent(
    db,
    scope,
    unique(rows.flatMap((r) => (r.site_url_id ? [r.site_url_id] : []))),
  );
  const classifications = await classifyProjectQueries(
    db,
    scope.workspaceId,
    scope.projectId,
    rows.map((r) => r.normalized_query),
  );
  return rows.flatMap((row) => {
    const classification = classifications.get(row.normalized_query);
    if (!classification) return [];
    const fact = row.site_url_id ? byPage.get(row.site_url_id) : undefined;
    const { title, h1, primary } = fact ?? { title: '', h1: [], primary: '' };
    return [
      {
        observed_date: row.day,
        property_ref: row.property_ref,
        normalized_query: row.normalized_query,
        resolved_page_url: row.resolved_page_url,
        resolution_outcome: row.resolution_outcome,
        classification: classification.classification,
        classifier_version: classification.classifier_version,
        classification_override_id: classification.override_id,
        impressions: row.impressions,
        clicks: row.clicks,
        position: row.position,
        source_metric_row_id: row.source_metric_row_id,
        source_artifact_id: row.source_artifact_id,
        page_title: title,
        page_h1_texts: h1,
        page_primary_content: primary,
        page_content_usable:
          ['exact', 'resolved'].includes(row.resolution_outcome) &&
          !!(title.trim() || h1.some((v) => v.trim()) || primary.trim()),
        page_analysis_id: fact?.analysis_id ?? null,
        page_artifact_id: fact?.artifact_id ?? null,
      },
    ];
  });
}

export async function sourceMaterial(
  db: Database,
  scope: DemandScope,
  traffic: Awaited<ReturnType<typeof trafficSource>>,
  queryInputs: QueryInput[],
  queryRevision: string,
) {
  const queries = unique([
    ...traffic.inputs.filter((r) => r.target_kind === 'query').map((r) => r.target),
    ...queryInputs.map((r) => r.normalized_query),
  ]);
  const classifications = await classifyProjectQueries(
    db,
    scope.workspaceId,
    scope.projectId,
    queries,
  );
  return {
    traffic: traffic.material,
    query_evidence_revision: queryRevision,
    query_classifications: [...classifications]
      .sort(([a], [b]) => compareText(a, b))
      .map(([key, v]) => ({
        query: key,
        classification: v.classification,
        classifier_version: v.classifier_version,
        override_id: v.override_id,
      })),
    page_evidence: [
      ...new Map(
        queryInputs.flatMap((r): [string, string[]][] =>
          r.page_analysis_id && r.page_artifact_id
            ? [
                [
                  JSON.stringify([r.page_analysis_id, r.page_artifact_id]),
                  [r.page_analysis_id, r.page_artifact_id],
                ],
              ]
            : [],
        ),
      ),
    ]
      .sort(([a], [b]) => compareText(a, b))
      .map(([, pair]) => pair),
  };
}

export async function demandSourceRevision(db: Database, scope: DemandScope) {
  const owned = sql<boolean>`workspace_id = ${scope.workspaceId}::uuid and project_id = ${scope.projectId}::uuid`;
  const window = sql<boolean>`window_start = ${scope.windowStart}::date and window_end = ${scope.windowEnd}::date`;
  const inputs = await sql<Record<string, string | null>>`select
    (select id::text || ':' || created_at::text from traffic_snapshots
      where ${owned} and ${window} and granularity = 'day'
      order by created_at desc, id desc limit 1) as traffic,
    (select count(*)::text || ':' || max(created_at)::text from site_page_analyses
      where ${owned} and status = 'completed'
        and created_at >= ${scope.windowStart}::date::timestamp at time zone 'UTC'
        and created_at < (${scope.windowEnd}::date + 1)::timestamp at time zone 'UTC') as pages,
    (select brand_name from projects
      where workspace_id = ${scope.workspaceId}::uuid and id = ${scope.projectId}::uuid) as project,
    (select md5(string_agg(b.name || ':' || coalesce(a.alias, ''), ',' order by a.alias))
      from brands b left join brand_aliases a on a.brand_id = b.id
      where b.workspace_id = ${scope.workspaceId}::uuid and b.project_id = ${scope.projectId}::uuid) as brand,
    (select md5(string_agg(domain, ',' order by domain)) from owned_domains where ${owned}) as domains,
    (select max(ordinal)::text from branded_query_overrides where ${owned}) as overrides`.execute(
    db,
  );
  return canonicalHash(
    {
      window: [scope.windowStart, scope.windowEnd],
      partitions: await partitionEpoch(db, scope),
      inputs: inputs.rows[0],
      analyzer_version: policy.demand.DEMAND_ANALYZER_VERSION,
      formula_version: policy.demand.DEMAND_FORMULA_VERSION,
      evidence_version: policy.demand.QUERY_EVIDENCE_ANALYZER_VERSION,
      classifier_version: policy.demand.BRANDED_QUERY_CLASSIFIER_VERSION,
      resolver_version: policy.demand.PAGE_EQUIVALENCE_RESOLVER_VERSION,
    },
    false,
  ).slice(0, 24);
}
