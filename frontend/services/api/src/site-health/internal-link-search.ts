import { sql } from 'kysely';

import { providerMapped } from '../ai-traffic/pages.ts';
import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';
import type { LinkScope } from './internal-link-pages.ts';

export type SearchSignal = { impressions: number; position: number | null; queries: string[] };
export type SearchState = 'not_connected' | 'no_query_data' | 'available';

export async function searchSignals(
  db: Database,
  scope: LinkScope,
): Promise<{ state: SearchState; pages: Map<string, SearchSignal> }> {
  const pages = new Map<string, SearchSignal>();
  if (!(await providerMapped(db, scope, 'gsc'))) return { state: 'not_connected', pages };
  const snapshot = await db
    .selectFrom('query_evidence_snapshots')
    .select('id')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('state', '=', policy.demand.QUERY_EVIDENCE_STATE_AVAILABLE)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .executeTakeFirst();
  if (!snapshot) return { state: 'no_query_data', pages };
  const rows = await db
    .selectFrom('query_evidence_rows')
    .select(['site_url_id', 'normalized_query'])
    .select(sql<number>`sum(impressions)::float8`.as('impressions'))
    .select(sql<number>`sum(position * impressions)::float8`.as('position_weighted'))
    .select(
      sql<number>`coalesce(sum(impressions) filter (where position is not null), 0)::float8`.as(
        'position_impressions',
      ),
    )
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('snapshot_id', '=', snapshot.id)
    .where('site_url_id', 'is not', null)
    .groupBy(['site_url_id', 'normalized_query'])
    .orderBy(sql`sum(impressions)`, 'desc')
    .orderBy('normalized_query')
    .execute();
  const totals = new Map<string, SearchSignal & { weighted: number; weight: number }>();
  for (const row of rows) {
    if (row.site_url_id === null) continue;
    const page = totals.get(row.site_url_id) ?? {
      impressions: 0,
      position: null,
      queries: [],
      weighted: 0,
      weight: 0,
    };
    page.impressions += row.impressions;
    page.weighted += row.position_weighted ?? 0;
    page.weight += row.position_impressions;
    if (
      row.impressions > 0 &&
      page.queries.length < policy.internal_links.max_search_queries_per_page
    )
      page.queries.push(row.normalized_query);
    totals.set(row.site_url_id, page);
  }
  for (const [id, { weighted, weight, ...signal }] of totals)
    pages.set(id, { ...signal, position: weight ? weighted / weight : null });
  return { state: 'available', pages };
}
