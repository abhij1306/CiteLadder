import type { IssueFixes, IssueFixProgress } from '@citeladder/contracts/site-health';
import { sql } from 'kysely';

import type { Database } from '../db/database.ts';
import { notFound } from '../errors.ts';
import { markIssueFixed } from './issue-states.ts';
import { crawlError } from './planner-policy.ts';
import { loadCrawl, pageAuditsSql, viewIssuesSql, type Crawl } from './reads/crawl.ts';
import {
  catalogRuleOf,
  issueGroupId,
  ruleTitle,
  siteLevelRule,
  siteLevelScope,
} from './reads/rules.ts';
import { rerunTrackedPages } from './selection.ts';

const FIXED_STATES = ['marked_fixed', 'resolved'];

const issuePagesFrom = (crawl: Crawl) => {
  const began = new Date(crawl.started_at ?? crawl.created_at);
  const view = sql`latest_audits`;
  return sql`
  from (
    with latest_audits as materialized (${pageAuditsSql(crawl)})
    select v.site_url_id, v.rule_id
    from site_issues v where ${viewIssuesSql(crawl, 'v', view)}
    union
    select a.site_url_id, r.rule_id
    from latest_audits a
    join site_issue_states r on r.workspace_id = ${crawl.workspace_id}
      and r.project_id = ${crawl.project_id} and r.site_url_id = a.site_url_id
      and r.source_crawl_id = a.crawl_id and r.state = 'resolved' and r.resolved_at > ${began}
    join (select distinct g.rule_id from site_issues g
      where ${viewIssuesSql(crawl, 'g', view)}) g on g.rule_id = r.rule_id
  ) i
  left join site_issue_states s on s.workspace_id = ${crawl.workspace_id}
    and s.project_id = ${crawl.project_id} and s.site_url_id = i.site_url_id and s.rule_id = i.rule_id
  left join monitored_site_urls m on m.workspace_id = ${crawl.workspace_id}
    and m.project_id = ${crawl.project_id} and m.site_url_id = i.site_url_id and m.active`;
};

const rerunnable = sql`m.id is not null and s.state is distinct from 'resolved'
  and not ${siteLevelRule}`;

export async function issueFixes(
  db: Database,
  workspaceId: string,
  crawlId: string,
): Promise<IssueFixes> {
  const crawl = await loadCrawl(db, workspaceId, crawlId);
  const rows = await sql<{
    rule_id: string;
    affected: number;
    fixed: number;
    verified: number;
    rerun: number | null;
  }>`
    select i.rule_id,
      count(distinct i.site_url_id)::int as affected,
      count(distinct i.site_url_id) filter (where s.state = any(${FIXED_STATES}::text[]))::int as fixed,
      count(distinct i.site_url_id) filter (where s.state = 'resolved')::int as verified,
      -- A site-level finding has no page a re-audit judges: not applicable, not zero.
      case when ${siteLevelRule} then null
        else count(distinct i.site_url_id) filter (where ${rerunnable})::int end as rerun
    ${issuePagesFrom(crawl)}
    group by i.rule_id
    order by i.rule_id`.execute(db);
  const siteLevel = await sql<{ rule_id: string; evidence: unknown }>`
    select i.rule_id, i.evidence from site_issues i
    where ${viewIssuesSql(crawl, 'i')} and ${siteLevelRule}`.execute(db);
  const scopes = new Map(
    siteLevel.rows.map((row) => [
      issueGroupId(crawl.id, row.rule_id),
      siteLevelScope(row.rule_id, row.evidence),
    ]),
  );
  return {
    crawl_id: crawl.id,
    items: rows.rows.map((row) => {
      const groupId = issueGroupId(crawl.id, row.rule_id);
      const scope = scopes.get(groupId);
      const pages = (homepage: number) => (scope ? Math.sign(homepage) * scope.affected : homepage);
      return {
        group_id: groupId,
        affected_url_count: scope ? scope.affected : row.affected,
        fixed_url_count: pages(row.fixed),
        verified_url_count: pages(row.verified),
        rerun_url_count: row.rerun,
      };
    }),
  };
}

type IssuePage = { site_url_id: string; state: string | null; rerunnable: boolean };

async function retiredRuleOf(db: Database, crawl: Crawl, groupId: string) {
  const { rows } = await sql<{ rule_id: string }>`
    select distinct i.rule_id ${issuePagesFrom(crawl)}`.execute(db);
  return rows.find((row) => issueGroupId(crawl.id, row.rule_id) === groupId)?.rule_id;
}

async function issueGroup(db: Database, crawl: Crawl, groupId: string) {
  const ruleId = catalogRuleOf(crawl.id, groupId) ?? (await retiredRuleOf(db, crawl, groupId));
  if (ruleId === undefined) throw notFound('Issue');
  const pages = await sql<IssuePage>`
    select i.site_url_id, s.state, bool_and(${rerunnable}) as rerunnable
    ${issuePagesFrom(crawl)}
    where i.rule_id = ${ruleId}
    group by i.site_url_id, s.state
    order by i.site_url_id`.execute(db);
  if (pages.rows.length === 0) throw notFound('Issue');
  return { ruleId, pages: pages.rows };
}

export async function issueTitle(
  db: Database,
  workspaceId: string,
  issue: Readonly<{ crawl_id: string; group_id: string }>,
) {
  const crawl = await loadCrawl(db, workspaceId, issue.crawl_id);
  return ruleTitle((await issueGroup(db, crawl, issue.group_id)).ruleId);
}

export async function markIssueGroupFixed(
  db: Database,
  workspaceId: string,
  crawlId: string,
  groupId: string,
): Promise<IssueFixProgress> {
  const crawl = await loadCrawl(db, workspaceId, crawlId);
  const group = await issueGroup(db, crawl, groupId);
  await markIssueFixed(db, {
    workspaceId,
    projectId: crawl.project_id,
    ruleId: group.ruleId,
    siteUrlIds: group.pages.map((page) => page.site_url_id),
  });
  const progress = (await issueFixes(db, workspaceId, crawlId)).items.find(
    (item) => item.group_id === groupId,
  );
  if (progress === undefined) throw notFound('Issue');
  return progress;
}

export async function rerunIssueGroup(
  db: Database,
  workspaceId: string,
  crawlId: string,
  groupId: string,
) {
  const crawl = await loadCrawl(db, workspaceId, crawlId);
  const group = await issueGroup(db, crawl, groupId);
  const rerun = await rerunTrackedPages(db, workspaceId, crawl.project_id, (tracked) => {
    const members = new Set(tracked);
    const pages = group.pages
      .filter((page) => page.rerunnable && members.has(page.site_url_id))
      .map((page) => page.site_url_id);
    if (!pages.length)
      crawlError(
        'No tracked page this issue is still open on can be re-audited; a full crawl checks it',
        'rerun_not_allowed',
        409,
      );
    return pages;
  });
  return { crawl_id: rerun.id, page_count: rerun.admitted_url_count };
}
