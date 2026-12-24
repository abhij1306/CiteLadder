import { sql } from 'kysely';

import type { Database } from '../../db/database.ts';
import type { Crawl } from './crawl.ts';
import { siteLevelRuleOf } from './rules.ts';

export function currentIssueFilter(issue: string, analysis: string) {
  const evaluation = sql.ref(issue + '.evaluation_id');
  const sources = sql.ref(analysis + '.source_evaluation_ids');
  const issueAnalysis = sql.ref(issue + '.analysis_id');
  const analysisId = sql.ref(analysis + '.id');
  return sql`(${evaluation} = any(${sources})
    or (${issueAnalysis} = ${analysisId} and exists(
      select 1 from site_rule_evaluations e
      where e.id = ${evaluation} and e.analysis_id = ${issueAnalysis}
        and e.source_architecture_id is not null)))`;
}

export function shownIssueFilter(issue: string, analysis: string) {
  const ref = (alias: string, column: string) => sql.ref(`${alias}.${column}`);
  return sql`(${ref(issue, 'site_url_id')} = ${ref(analysis, 'site_url_id')}
    and not ${siteLevelRuleOf(issue)}
    and ${ref(issue, 'crawl_id')} = ${ref(analysis, 'crawl_id')}
    and ${currentIssueFilter(issue, analysis)})`;
}

export async function currentIssueRules(db: Database, crawl: Crawl, analysisIds: string[]) {
  const result = new Map<string, string[]>();
  if (!analysisIds.length) return result;
  const { rows } = await sql<{ analysis_id: string; rule_id: string }>`
    select distinct a.id as analysis_id, i.rule_id
    from site_page_analyses a
    join site_issues i on i.workspace_id = a.workspace_id and ${shownIssueFilter('i', 'a')}
    where a.workspace_id = ${crawl.workspace_id} and a.project_id = ${crawl.project_id}
      and a.id = any(${analysisIds}::uuid[])
    order by a.id, i.rule_id`.execute(db);
  for (const row of rows)
    result.set(row.analysis_id, [...(result.get(row.analysis_id) ?? []), row.rule_id]);
  return result;
}

export async function currentRuleEvidence(
  db: Database,
  crawl: Crawl,
  { analysisIds, ruleId }: { analysisIds: string[]; ruleId: string },
) {
  const result = new Map<string, unknown>();
  if (!analysisIds.length) return result;
  const { rows } = await sql<{ analysis_id: string; evidence: unknown }>`
    select distinct on (a.id) a.id as analysis_id, i.evidence
    from site_page_analyses a
    join site_issues i on i.workspace_id = a.workspace_id and ${shownIssueFilter('i', 'a')}
    where a.workspace_id = ${crawl.workspace_id} and a.project_id = ${crawl.project_id}
      and a.id = any(${analysisIds}::uuid[]) and i.rule_id = ${ruleId}
    order by a.id, i.created_at, i.id`.execute(db);
  for (const row of rows) result.set(row.analysis_id, row.evidence);
  return result;
}
