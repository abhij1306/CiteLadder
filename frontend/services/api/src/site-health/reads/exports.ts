import {
  isMetaSuggestionRule,
  metaSuggestionField,
  type AffectedPage,
} from '@citeladder/contracts/site-health';

import { policy } from '../../config.ts';
import type { Database } from '../../db/database.ts';
import { csvStream, tableCsv, tableMarkdown } from '../../http/table-export.ts';
import { compareText } from '../../text-order.ts';
import { siteReadSettings } from '../runtime.ts';
import {
  issueGroup,
  issueOccurrences,
  issues,
  type IssueFilters,
  type IssueGroup,
  type IssueView,
  type Paging,
} from './issues.ts';
import type { PageRowFilters } from './page-filters.ts';
import { pagesExceed, type PageSort } from './page-rows.ts';
import { readPagesAhead } from './pages-ahead.ts';
import { pages } from './pages.ts';
import { loadCrawl } from './crawl.ts';

export const VIEW_NAMES = ['pages', 'issues'] as const;
const PAGE_COLUMNS = [
  'normalized_url',
  'display_url',
  'title',
  'monitored',
  'analysis_status',
  'error_code',
  'page_kind',
  'inbound_count',
  'issue_count',
  'web_fundamentals_score',
  'aeo_readiness_score',
  'aeo_measurement_state',
  'aeo_measurement_coverage',
  'last_audited',
];
const ISSUES_TITLE = 'Site Health — Issues';
const ISSUE_COLUMNS = [
  'title',
  'dimension',
  'category',
  'severity',
  'page_kind',
  'affected_url_count',
  'description',
  'remediation',
  'created_at',
];

const EXPORT_PAGE = policy.site_health.reads.export_page_size;

type ExportScope = { workspaceId: string; crawlId: string };
export type TableExportRequest = ExportScope &
  (
    | { view: 'pages'; filters: PageRowFilters; sort: PageSort }
    | { view: 'issues'; format: 'csv' | 'md'; filters: IssueFilters; issueView: IssueView }
  );

async function drain<T>(
  read: (paging: Paging) => Promise<{ items: T[]; next_cursor: string | null }>,
) {
  const max = siteReadSettings().maxExportItems;
  const rows: T[] = [];
  let cursor: string | null = null;
  for (;;) {
    const page = await read({ limit: EXPORT_PAGE, cursor }); // NOSONAR
    rows.push(...page.items);
    cursor = page.next_cursor;
    if (rows.length >= max || cursor === null)
      return { rows: rows.slice(0, max), truncated: cursor !== null || rows.length > max };
  }
}

async function pagesExport(
  db: Database,
  { workspaceId, crawlId, filters, sort }: Extract<TableExportRequest, { view: 'pages' }>,
) {
  const max = siteReadSettings().maxExportItems;
  const limit = policy.site_health.reads.pages_export_page_size;
  const read = (cursor: string | null) =>
    pages(db, workspaceId, crawlId, filters, sort, { limit, cursor });
  const crawl = await loadCrawl(db, workspaceId, crawlId);
  await readPagesAhead(db, crawl);
  const first = await read(null);
  const truncated =
    first.items.length > max ||
    (first.next_cursor !== null && (await pagesExceed(db, crawl, { filters, max })));
  async function* batches() {
    let page = first;
    let written = 0;
    for (;;) {
      yield page.items.slice(0, max - written);
      written += page.items.length;
      if (written >= max || page.next_cursor === null) return;
      page = await read(page.next_cursor); // NOSONAR
    }
  }
  return { body: csvStream('site-health-pages', PAGE_COLUMNS, batches()), truncated };
}

export async function tableExport(db: Database, request: TableExportRequest) {
  const { workspaceId, crawlId } = request;
  if (request.view === 'pages') return pagesExport(db, request);
  const crawl = await loadCrawl(db, workspaceId, crawlId);
  const { rows, truncated } = await drain((paging) =>
    issues(db, crawl, request.filters, paging, request.issueView),
  );
  const cells = rows.map((row) => ({ ...row, page_kind: row.page_kinds.join(', ') }));
  return {
    body:
      request.format === 'csv'
        ? tableCsv(ISSUE_COLUMNS, cells)
        : tableMarkdown(ISSUES_TITLE, ISSUE_COLUMNS, cells),
    truncated,
  };
}

const INTERNAL_EVIDENCE = /(?:^|_)(?:ids?|version)$/u;
const ISSUE_PAGE_COLUMNS = ['normalized_url', 'page_kind', 'value', 'value_length'];
const VALUE_EVIDENCE: Record<AffectedPage['value']['kind'], readonly string[]> = {
  title: ['title', 'length'],
  meta_description: ['meta_description', 'length'],
  h1_count: ['h1_count'],
  word_count: ['word_count'],
  none: [],
  unavailable: [],
};

function valueCells(value: AffectedPage['value']) {
  switch (value.kind) {
    case 'title':
    case 'meta_description':
      return { value: value.text, value_length: value.length };
    case 'h1_count':
    case 'word_count':
      return { value: value.count, value_length: null };
    case 'none':
    case 'unavailable':
      return { value: null, value_length: null };
    default: {
      const unhandled: never = value;
      return unhandled;
    }
  }
}

async function readySuggestions(db: Database, group: IssueGroup, siteUrlIds: readonly string[]) {
  const ruleId = group.representative.rule_id;
  if (!isMetaSuggestionRule(ruleId) || !siteUrlIds.length) return null;
  const rows = await db
    .selectFrom('page_meta_suggestions')
    .select(['site_url_id', 'suggestion'])
    .where('workspace_id', '=', group.crawl.workspace_id)
    .where('project_id', '=', group.crawl.project_id)
    .where('rule_id', '=', ruleId)
    .where('status', '=', 'ready')
    .where('site_url_id', 'in', [...siteUrlIds])
    .execute();
  return {
    column: `suggested_${metaSuggestionField(ruleId)}`,
    bySite: new Map(rows.map((row) => [row.site_url_id, row.suggestion])),
  };
}

export async function issueExport(
  db: Database,
  request: ExportScope & { groupId: string; siteUrlIds: readonly string[] | null },
) {
  const group = await issueGroup(db, request);
  const { rows: shown, truncated } = await drain((paging) =>
    issueOccurrences(db, group, { paging, siteUrlIds: request.siteUrlIds }),
  );
  const suggested = await readySuggestions(
    db,
    group,
    shown.map((page) => page.site_url_id),
  );
  const { remediation } = group.representative;
  const repeated = new Set(shown.flatMap((page) => VALUE_EVIDENCE[page.value.kind]));
  const evidenceKeys = [...new Set(shown.flatMap((page) => Object.keys(page.evidence)))]
    .filter((key) => !repeated.has(key) && !INTERNAL_EVIDENCE.test(key))
    .sort(compareText);
  const rows = shown.map((page) => ({
    normalized_url: page.normalized_url,
    page_kind: page.page_kind,
    ...valueCells(page.value),
    ...(suggested ? { [suggested.column]: suggested.bySite.get(page.site_url_id) ?? null } : {}),
    ...Object.fromEntries(evidenceKeys.map((key) => [`evidence.${key}`, page.evidence[key]])),
    remediation,
  }));
  const columns = [
    ...ISSUE_PAGE_COLUMNS,
    ...(suggested ? [suggested.column] : []),
    ...evidenceKeys.map((key) => `evidence.${key}`),
    'remediation',
  ];
  return { body: tableCsv(columns, rows), truncated };
}
