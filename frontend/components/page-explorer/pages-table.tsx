import { Fragment, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { PageTabEnd } from '@/components/templates/page-tab-end';
import type { z } from 'zod';
import type { aiTrafficPagesSchema } from '@citeladder/contracts/ai-traffic';
import { Absence } from '@/components/ui/absence';
import { DataTable, type DataTableColumn, type DataTableState } from '@/components/ui/data-table';
import { TableCell, TableRow, TableTime, UrlText } from '@/components/ui/table';
import { Pressable } from '@/components/ui/pressable';
import { TextLink } from '@/components/ui/text-link';
import { SearchX } from '@/lib/icons';
import type { TrafficPagesSort } from '@/lib/config/crawl-logs';
import { DisplayTime } from '@/components/ui/display-time';
import { aiTrafficQueries, type TrafficTableScope } from '@/lib/api/ai-traffic';
import { formatAmount, formatCount, formatMean, ownOrigin, percentText } from '@/lib/format';
import { useProjectScope } from '@/lib/project/active-project-scope';
import { useCursorTableQuery } from '@/lib/table/use-cursor-table-query';
import { TrafficLeg, trafficLegExplanation } from '@/components/ai-traffic/url-panel';
import { TrafficPageDrawer } from '@/components/ai-traffic/traffic-page-drawer';
import { ClampText } from '@/components/ui/clamp-text';

type PageRow = z.infer<typeof aiTrafficPagesSchema>['items'][number];

const SORT_BY_COLUMN: Readonly<Record<string, TrafficPagesSort>> = {
  path: 'url_asc',
  clicks: 'clicks_desc',
  impressions: 'impressions_desc',
  organic: 'organic_sessions_desc',
  crawl: 'requests_desc',
  referrals: 'sessions_desc',
  'key-events': 'key_events_desc',
  revenue: 'purchase_revenue_desc',
  citations: 'citations_desc',
  findings: 'findings_desc',
};

const PAGE_COLUMNS: readonly DataTableColumn[] = [
  { key: 'path', label: 'Page', kind: 'identity' },
  { key: 'clicks', label: 'Clicks', kind: 'number' },
  { key: 'impressions', label: 'Impressions', kind: 'number', priority: 'low' },
  { key: 'ctr', label: 'CTR', kind: 'number' },
  { key: 'position', label: 'Position', kind: 'number', priority: 'low' },
  { key: 'organic', label: 'Organic sessions', kind: 'number' },
  { key: 'referrals', label: 'AI referrals', kind: 'number' },
  { key: 'citations', label: 'Citations', kind: 'number' },
  { key: 'findings', label: 'Issues', kind: 'number' },
  { key: 'crawl', label: 'Bot requests', kind: 'number' },
  { key: 'key-events', label: 'Key events', kind: 'number', priority: 'low' },
  { key: 'revenue', label: 'Purchase revenue', kind: 'number', priority: 'low' },
  { key: 'last-crawl', label: 'Last crawl', kind: 'date', priority: 'low' },
  { key: 'errors', label: '4xx / 5xx', kind: 'number', priority: 'low' },
];

const ABSENT: Readonly<Record<string, (row: PageRow) => boolean>> = {
  clicks: (row) => row.search_clicks.value === null,
  impressions: (row) => row.search_impressions === null,
  ctr: (row) => row.search_impressions === null || row.search_clicks.value === null,
  position: (row) => row.search_position === null,
  organic: (row) => row.organic_sessions.value === null,
  crawl: (row) => row.crawl.value === null,
  referrals: (row) => row.referrals.value === null,
  citations: (row) => row.citations.value === null,
  findings: (row) => row.findings.value === null,
  'key-events': (row) => row.key_events === null,
  revenue: (row) => row.purchase_revenue === null,
  'last-crawl': (row) => row.last_crawl === null,
  errors: (row) => row.errors_4xx === null && row.errors_5xx === null,
};

function measuredPageColumns<C extends Pick<DataTableColumn, 'key'>>(
  columns: readonly C[],
  rows: readonly PageRow[],
): C[] {
  if (!rows.length) return [...columns];
  return columns.filter((column) => {
    const absent = ABSENT[column.key];
    return !absent || !rows.every(absent);
  });
}

function pageColumns({
  sort,
  onSort,
  currency,
}: Readonly<{
  sort: TrafficPagesSort;
  onSort: (sort: TrafficPagesSort) => void;
  currency: string | null;
}>): readonly DataTableColumn[] {
  return PAGE_COLUMNS.map((column) => {
    const order = SORT_BY_COLUMN[column.key];
    const label =
      column.key === 'revenue' && currency ? `${column.label} (${currency})` : column.label;
    if (!order) return { ...column, label };
    return {
      ...column,
      label,
      sort: {
        active: sort === order,
        descending: order !== 'url_asc',
        onSort: () => onSort(order),
      },
    };
  });
}

const NOTHING_MEASURED: DataTableState = {
  kind: 'not_measured',
  description: 'No signal measured these pages in this window.',
};

export function PagesTable({
  workspaceId,
  projectId,
  filters,
  ready = true,
  sort,
  onSort,
  onClearFilters,
  actions,
  emptyAction,
}: TrafficTableScope &
  Readonly<{
    ready?: boolean;
    sort: TrafficPagesSort;
    onSort: (sort: TrafficPagesSort) => void;
    onClearFilters: (() => void) | null;
    actions?: ReactNode;
    emptyAction?: ReactNode;
  }>) {
  const [urlHash, setUrlHash] = useState<string | null>(null);
  const { page, table } = useCursorTableQuery({
    workspaceId,
    scopeId: projectId,
    scope: { ...filters, sort },
    enabled: ready,
    query: (request) =>
      aiTrafficQueries.pages({ workspaceId, projectId }, { ...filters, sort, ...request }),
    noun: 'pages',
    loading: 'Loading pages…',
    subject: 'the pages',
    empty: () =>
      onClearFilters
        ? { kind: 'filtered', onClear: onClearFilters }
        : {
            kind: 'empty',
            icon: SearchX,
            heading: 'No pages were observed',
            action: emptyAction,
          },
  });
  useQuery({
    ...aiTrafficQueries.pages(
      { workspaceId, projectId },
      { ...filters, sort, limit: table.pageSize },
    ),
    enabled: !ready,
  });
  const rows = page?.items ?? [];
  const currency = page?.currency_code ?? null;
  const columns = measuredPageColumns(pageColumns({ sort, onSort, currency }), rows);
  const nothingMeasured = rows.length > 0 && columns.length === 1;
  return (
    <>
      <InventoryDate data={page} />
      <DataTable
        label="Pages with search, analytics, AI and site health signals"
        columns={columns}
        {...table}
        actions={actions}
        state={nothingMeasured ? NOTHING_MEASURED : table.state}
      >
        {rows.map((r) => (
          <TrafficPageRow
            key={r.url_hash}
            r={r}
            columns={columns}
            currency={currency}
            onOpen={setUrlHash}
          />
        ))}
      </DataTable>
      <TrafficPageDrawer
        urlHash={urlHash}
        onClose={() => setUrlHash(null)}
        filters={{
          range: filters.range,
          verification: filters.verification,
          bot_id: filters.bot_id,
        }}
      />
    </>
  );
}

function Unavailable({ reason }: Readonly<{ reason: string }>) {
  return <Absence state="unavailable" reason={reason} />;
}

function TrafficErrors({ page }: Readonly<{ page: PageRow }>) {
  const reason = trafficLegExplanation(page.crawl, 'Crawler requests');
  if (page.errors_4xx === null && page.errors_5xx === null)
    return <Unavailable reason={`4xx and 5xx unavailable: ${reason}`} />;
  return (
    <>
      {page.errors_4xx ?? <Unavailable reason={`4xx unavailable: ${reason}`} />} /{' '}
      {page.errors_5xx ?? <Unavailable reason={`5xx unavailable: ${reason}`} />}
    </>
  );
}

function ClickThrough({ page }: Readonly<{ page: PageRow }>) {
  const clicks = page.search_clicks.value,
    impressions = page.search_impressions;
  if (clicks === null || impressions === null)
    return <Unavailable reason={trafficLegExplanation(page.search_clicks, 'Search Console')} />;
  if (impressions === 0) return <Absence state="none" label="No impressions" />;
  return (
    <TrafficLeg
      leg={{ ...page.search_clicks, value: clicks / impressions }}
      unit="click-through rate"
      format={percentText}
    />
  );
}

const CELLS: Readonly<Record<string, (row: PageRow, currency: string | null) => ReactNode>> = {
  clicks: (r) => (
    <TableCell numeric>
      <TrafficLeg leg={r.search_clicks} unit="clicks" />
    </TableCell>
  ),
  impressions: (r) => (
    <TableCell numeric>
      {r.search_impressions === null ? (
        <Unavailable reason={trafficLegExplanation(r.search_clicks, 'Search Console')} />
      ) : (
        formatCount(r.search_impressions)
      )}
    </TableCell>
  ),
  ctr: (r) => (
    <TableCell numeric>
      <ClickThrough page={r} />
    </TableCell>
  ),
  position: (r) => (
    <TableCell numeric>
      {r.search_position === null ? (
        <Unavailable
          reason={
            r.search_clicks.value === null
              ? trafficLegExplanation(r.search_clicks, 'Search Console')
              : 'No average position in this window.'
          }
        />
      ) : (
        formatMean(r.search_position)
      )}
    </TableCell>
  ),
  organic: (r) => (
    <TableCell numeric>
      <TrafficLeg leg={r.organic_sessions} unit="sessions" />
    </TableCell>
  ),
  crawl: (r) => (
    <TableCell numeric>
      <TrafficLeg leg={r.crawl} unit="requests" />
    </TableCell>
  ),
  referrals: (r) => (
    <TableCell numeric>
      <TrafficLeg leg={r.referrals} unit="sessions" />
    </TableCell>
  ),
  citations: (r) => (
    <TableCell numeric>
      <TrafficLeg leg={r.citations} unit="citations" />
    </TableCell>
  ),
  'key-events': (r) => (
    <TableCell numeric>
      {r.key_events === null ? (
        <Unavailable reason="Key events unavailable for this window." />
      ) : (
        formatCount(r.key_events)
      )}
    </TableCell>
  ),
  revenue: (r, currency) => (
    <TableCell numeric>
      {r.purchase_revenue === null ? (
        <Unavailable reason="Purchase revenue unavailable for this window." />
      ) : (
        formatAmount(r.purchase_revenue, currency)
      )}
    </TableCell>
  ),
  findings: (r) => (
    <TableCell numeric>
      <TrafficLeg leg={r.findings} unit="findings" />
    </TableCell>
  ),
  'last-crawl': (r) => (
    <TableCell>
      {r.last_crawl ? (
        <TableTime value={r.last_crawl} />
      ) : (
        <Unavailable reason="Last crawl unavailable for this window." />
      )}
    </TableCell>
  ),
  errors: (r) => (
    <TableCell numeric>
      <TrafficErrors page={r} />
    </TableCell>
  ),
};

function TrafficPageRow({
  r,
  columns,
  currency,
  onOpen,
}: Readonly<{
  r: PageRow;
  columns: readonly DataTableColumn[];
  currency: string | null;
  onOpen: (hash: string) => void;
}>) {
  const { project } = useProjectScope();
  return (
    <TableRow>
      <TableCell>
        <TextLink asChild underline="hover">
          <Pressable
            onClick={() => onOpen(r.url_hash)}
            box="row"
            aria-label={`View signals for ${r.canonical_url}`}
          >
            <UrlText
              url={r.canonical_url}
              origin={ownOrigin(r.canonical_url, project.website_url)}
            />
          </Pressable>
        </TextLink>
      </TableCell>
      {columns.map((column) => (
        <Fragment key={column.key}>{CELLS[column.key]?.(r, currency)}</Fragment>
      ))}
    </TableRow>
  );
}

function InventoryDate({
  data,
}: Readonly<{ data: z.infer<typeof aiTrafficPagesSchema> | undefined }>) {
  const date = data?.observed_crawl_coverage.inventory_date;
  if (!date) return null;
  return (
    <PageTabEnd fallback={null}>
      <ClampText>
        Inventory <DisplayTime value={date} dateOnly />
      </ClampText>
    </PageTabEnd>
  );
}
