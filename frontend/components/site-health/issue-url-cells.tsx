import { useState } from 'react';

import type { PageSummary } from '@citeladder/contracts';

import { PageKindBadge } from '@/components/site-health/page-kind-badge';
import { pageKindFilter } from '@/components/site-health/page-kind-filter';
import { PageLink } from '@/components/site-health/page-link';
import { SubmittedSearch } from '@/components/site-health/submitted-search';
import { Absence, printed } from '@/components/ui/absence';
import { ClampText } from '@/components/ui/clamp-text';
import type { DataTableColumn } from '@/components/ui/data-table';
import { scoreTone } from '@/components/ui/score-gauge';
import { StatusMark } from '@/components/ui/status-mark';
import { TableCell, UrlText } from '@/components/ui/table';
import { siteHealthQueries } from '@/lib/api/site-health-queries';
import { formatCount, sharedOrigin } from '@/lib/format';
import { ICONS } from '@/lib/icons';
import { formatScore } from '@/lib/site-health/status';
import { useCursorTableQuery } from '@/lib/table/use-cursor-table-query';

export const LEAD_COLUMNS: readonly DataTableColumn[] = [
  { key: 'url', label: 'URL', kind: 'identity' },
  { key: 'kind', label: 'Kind', kind: 'status', width: 'category' },
];
export const METRIC_COLUMNS: readonly DataTableColumn[] = [
  { key: 'inlinks', label: 'Linked from', kind: 'number', width: 'figure' },
  { key: 'depth', label: 'Depth', kind: 'number', width: 'figure' },
  { key: 'web', label: 'Web fundamentals', kind: 'number', width: 'figure', priority: 'low' },
  { key: 'aeo', label: 'AEO', kind: 'number', width: 'figure' },
];
export type PageSelection = Readonly<{
  ids: ReadonlySet<string>;
  onChange: (ids: ReadonlySet<string>) => void;
}>;

export type TableScope = Readonly<{
  workspaceId: string;
  crawlId: string;
  groupId: string;
  ruleId: string;
  initialPageKind?: string;
}>;

function Score({ score }: Readonly<{ score: number | null }>) {
  if (score === null) return <Absence state="not_measured" />;
  return <StatusMark tone={scoreTone(score)}>{printed(formatScore(score))}</StatusMark>;
}

export function useAffectedPages({
  workspaceId,
  crawlId,
  ruleId,
  initialPageKind = '',
}: TableScope) {
  const [pageKind, setPageKind] = useState(initialPageKind);
  const [search, setSearch] = useState('');
  const { page, table } = useCursorTableQuery({
    workspaceId,
    scopeId: [crawlId, ruleId],
    scope: [ruleId, pageKind, search],
    query: (request) =>
      siteHealthQueries.pages(workspaceId, crawlId, {
        ...request,
        rule: ruleId,
        page_kind: pageKind || undefined,
        query: search || undefined,
      }),
    noun: 'pages',
    loading: 'Loading affected pages…',
    subject: 'the affected pages',
    empty: () => ({
      kind: 'empty',
      icon: ICONS.siteHealth,
      headingLevel: 3,
      heading: 'No affected pages match this view',
    }),
  });
  const rows: readonly PageSummary[] = page?.items ?? [];
  return {
    rows,
    table,
    origin: sharedOrigin(rows.map((row) => row.display_url)),
    filters: (onScopeChange?: () => void) => ({
      search: (
        <SubmittedSearch
          key={search}
          query={search}
          onApply={(next: string) => {
            onScopeChange?.();
            setSearch(next);
          }}
          placeholder="Search URLs…"
          label="Search URLs"
        />
      ),
      filters: [
        pageKindFilter({
          value: pageKind,
          onChange: (next: string) => {
            onScopeChange?.();
            setPageKind(next);
          },
        }),
      ],
    }),
  };
}

export function LeadCells({ row, origin }: Readonly<{ row: PageSummary; origin: string | null }>) {
  return (
    <>
      <TableCell>
        <PageLink
          text="body"
          underline="hover"
          crawlId={row.crawl_id}
          siteUrlId={row.site_url_id}
          box="row-center"
        >
          <UrlText url={row.display_url} origin={origin} />
        </PageLink>
      </TableCell>
      <TableCell wrap="nowrap">
        <PageKindBadge pageKind={row.page_kind} />
      </TableCell>
    </>
  );
}

export function CurrentText({ text }: Readonly<{ text: string | null | undefined }>) {
  if (text === undefined) return <Absence state="unavailable" />;
  return text?.trim() ? (
    <ClampText lines={1}>{text}</ClampText>
  ) : (
    <StatusMark tone="negative">Missing</StatusMark>
  );
}

export function MetricCells({ row }: Readonly<{ row: PageSummary }>) {
  return (
    <>
      <TableCell numeric>
        {row.inbound_count === null ? (
          <Absence state="not_measured" />
        ) : (
          formatCount(row.inbound_count)
        )}
      </TableCell>
      <TableCell numeric>
        {row.depth_from_home === null ? (
          <Absence state="not_measured" />
        ) : (
          formatCount(row.depth_from_home)
        )}
      </TableCell>
      <TableCell numeric>
        <Score score={row.web_fundamentals_score} />
      </TableCell>
      <TableCell numeric>
        <Score score={row.aeo_readiness_score} />
      </TableCell>
    </>
  );
}
