import { sql, type RawBuilder } from 'kysely';

import { containsPattern } from '../../db/like.ts';

export const PAGE_SCORE_ROLES = ['web_fundamentals', 'aeo_readiness'] as const;
type PageScoreRole = (typeof PAGE_SCORE_ROLES)[number];

const SCORE_COLUMNS: Record<PageScoreRole, string> = {
  web_fundamentals: 'a.web_fundamentals_score',
  aeo_readiness: 'a.aeo_readiness_score',
};

export type PageRowFilters = {
  status?: string | null;
  monitored?: boolean | null;
  pageKind?: string | null;
  query?: string | null;
  siteUrlId?: string;
  rule?: string | null;
  withIssues?: boolean | null;
  indexable?: boolean | null;
  score?: { role: PageScoreRole; max: number } | null;
};

export function pageFilterFingerprint(filters: PageRowFilters) {
  return {
    status: filters.status ?? null,
    monitored: filters.monitored ?? null,
    page_kind: filters.pageKind ?? null,
    query: filters.query?.trim().toLowerCase() || null,
    rule: filters.rule ?? null,
    with_issues: filters.withIssues ?? null,
    indexable: filters.indexable ?? null,
    score_role: filters.score?.role ?? null,
    max_score: filters.score?.max ?? null,
  };
}

const joined = (clauses: (RawBuilder<unknown> | null)[]) => {
  const present = clauses.filter((clause) => clause !== null);
  return present.length ? sql.join(present, sql` `) : sql``;
};

export function pageSetFilterSql(filters: PageRowFilters) {
  const search = filters.query?.trim().toLowerCase();
  const pattern = search ? containsPattern(search) : null;
  return joined([
    filters.siteUrlId ? sql`and u.id = ${filters.siteUrlId}::uuid` : null,
    pattern
      ? sql`and (lower(u.normalized_url) like ${pattern} or lower(u.display_url) like ${pattern})`
      : null,
    filters.monitored === false ? sql`and m.site_url_id is null` : null,
  ]);
}

export const pageAnalysisFilters = (filters: PageRowFilters) =>
  Boolean(filters.pageKind) ||
  Boolean(filters.rule) ||
  Boolean(filters.withIssues) ||
  typeof filters.indexable === 'boolean' ||
  Boolean(filters.score);

export const pageSetDecides = (filters: PageRowFilters) =>
  !filters.status && !pageAnalysisFilters(filters);

function issueClauses(filters: PageRowFilters, shownIssue: RawBuilder<unknown>) {
  const issueExists = (rule: string | null) => sql`and exists (
    select 1 from site_issues i
    where i.workspace_id = a.workspace_id ${rule === null ? sql`` : sql`and i.rule_id = ${rule}`}
      and ${shownIssue})`;
  return [
    filters.rule ? issueExists(filters.rule) : null,
    filters.withIssues ? issueExists(null) : null,
  ];
}

function measureClauses(filters: PageRowFilters) {
  const { indexable, score } = filters;
  return [
    filters.pageKind ? sql`and a.page_kind = ${filters.pageKind}` : null,
    typeof indexable === 'boolean' ? sql`and a.main_content_indexable = ${indexable}` : null,
    score ? sql`and round(${sql.ref(SCORE_COLUMNS[score.role])}) <= ${score.max}` : null,
  ];
}

export function pageFilterSql(filters: PageRowFilters, shownIssue: RawBuilder<unknown>) {
  return joined([...issueClauses(filters, shownIssue), ...measureClauses(filters)]);
}
