import { sql } from 'kysely';

import { policy } from '../config.ts';
import { matchesAsFilter, matchesUnseen, type Database } from '../db/database.ts';
import { chunksOf } from '../lists.ts';
import { persistIssueCatalog } from './issue-catalog.ts';
import { landIssueStates } from './issue-states.ts';
import { foldingSiteCrawl } from './reads/crawl.ts';
import { refreshSiteSnapshot } from './snapshot.ts';
import type { Crawl } from './site-task.ts';

export async function syncIssueCurrency(db: Database, crawl: Crawl, analysisIds: string[]) {
  const size = policy.site_health.crawl.finalize.batch_pages;
  for (const batch of chunksOf(analysisIds, size)) await syncBatch(db, crawl, batch); // NOSONAR
}

async function syncBatch(db: Database, crawl: Crawl, analysisIds: string[]) {
  await sql`
    with page_analysis as materialized (
      select workspace_id, crawl_id, is_current, source_evaluation_ids from site_page_analyses
      where id = any(${analysisIds}::uuid[]) and supersedes_analysis_id is null
      union all
      select workspace_id, crawl_id, is_current, source_evaluation_ids from site_page_analyses where supersedes_analysis_id = any(${analysisIds}::uuid[])
    ), current_evaluation as (
      select unnest(a.source_evaluation_ids) as id from page_analysis a
      where a.workspace_id = ${crawl.workspace_id} and a.crawl_id = ${crawl.id} and a.is_current
      union
      select e.id from site_rule_evaluations e
      join site_observed_architectures o
        on o.id = e.source_architecture_id and o.workspace_id = e.workspace_id
      where o.workspace_id = ${crawl.workspace_id} and o.crawl_id = ${crawl.id}
        and e.analysis_id = any(${analysisIds}::uuid[])
    )
    update site_issues i set is_current = (i.evaluation_id in (select id from current_evaluation))
    where ${matchesAsFilter('i.workspace_id', crawl.workspace_id)}
      and ${matchesUnseen('i.crawl_id', crawl.id)}
      and i.analysis_id = any(${analysisIds}::uuid[])
      and i.is_current is distinct from (i.evaluation_id in (select id from current_evaluation))`.execute(
    db,
  );
}

async function syncCrawlCurrency(db: Database, crawl: Crawl) {
  const size = policy.site_health.crawl.finalize.read_pages;
  let after: string | null = null;
  for (;;) {
    const rows: { analysis_id: string }[] = await db // NOSONAR
      .selectFrom('site_issues')
      .select('analysis_id')
      .distinct()
      .where('workspace_id', '=', crawl.workspace_id)
      .where('crawl_id', '=', crawl.id)
      .$if(after !== null, (query) => query.where('analysis_id', '>', after ?? ''))
      .orderBy('analysis_id')
      .limit(size)
      .execute();
    await syncIssueCurrency(
      db,
      crawl,
      rows.map((row) => row.analysis_id),
    ); // NOSONAR
    const last = rows.at(-1);
    if (!last || rows.length < size) return;
    after = last.analysis_id;
  }
}

export async function refreshIssueCurrency(
  db: Database,
  crawl: Crawl,
  { resync = true }: { resync?: boolean } = {},
): Promise<void> {
  if (resync) await syncCrawlCurrency(db, crawl);
  await landIssueStates(db, crawl);
  await persistIssueCatalog(db, crawl);
  const site = await foldingSiteCrawl(db, crawl);
  if (site) {
    await persistIssueCatalog(db, site);
    await refreshSiteSnapshot(db, site);
  }
}
