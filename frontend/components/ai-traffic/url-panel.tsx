import { isUnread, StaleNotice } from '@/components/ui/retained-read';
import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import type { z } from 'zod';
import type { trafficLegSchema, aiTrafficUrlSchema } from '@citeladder/contracts/ai-traffic';
import { Absence } from '@/components/ui/absence';
import { Pressable } from '@/components/ui/pressable';
import { formatCount, formatWindowDate } from '@/lib/format';
import { TextLink } from '@/components/ui/text-link';
import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import { Tooltip } from '@/components/ui/tooltip';
import { TableCell, TableRow } from '@/components/ui/table';
import { Text } from '@/components/ui/typography';
import { DisplayTime } from '@/components/ui/display-time';
import { aiTrafficQueries, type TrafficFilters } from '@/lib/api/ai-traffic';
import { useProjectScope } from '@/lib/project/active-project-scope';
import { projectDestination } from '@/lib/navigation/project-destination';
import { aiSourceLabel } from '@/lib/ai-traffic/series';
import { coverageLabel, legStateLabel, reasonLabel, words } from '@/lib/ai-traffic/vocabulary';
import { READ_FAILED, StateBlock } from '@/components/ui/state-block';
import { FactList } from '@/components/ui/facts';

type Leg = z.infer<typeof trafficLegSchema>;
type UrlEvidenceData = z.infer<typeof aiTrafficUrlSchema>;

export function TrafficLeg({
  leg,
  unit,
  format = formatCount,
}: Readonly<{ leg: Leg; unit: string; format?: (value: number) => string }>) {
  const detail = trafficLegExplanation(leg, unit);
  if (leg.value === null) return <LegAbsence leg={leg} reason={detail} />;
  const qualified =
    !['value', 'zero'].includes(leg.state) ||
    Boolean(leg.reason) ||
    Boolean(leg.coverage && leg.coverage !== 'complete');
  return qualified ? (
    <Tooltip content={detail}>
      <Pressable type="button" numeric box="auto-end" aria-label={`${format(leg.value)} ${unit}`}>
        {format(leg.value)}
      </Pressable>
    </Tooltip>
  ) : (
    format(leg.value)
  );
}
function LegAbsence({ leg, reason }: Readonly<{ leg: Pick<Leg, 'state'>; reason?: string }>) {
  if (leg.state === 'not_connected') return <Absence state="not_connected" reason={reason} />;
  return (
    <Absence
      state="unavailable"
      label={leg.state === 'unknown' ? 'Unknown' : undefined}
      reason={reason}
    />
  );
}
export function UrlTraffic({
  urlHash,
  filters = {},
}: Readonly<{ urlHash: string; filters?: TrafficFilters }>) {
  const { workspaceId, projectId } = useProjectScope();
  const query = useQuery(aiTrafficQueries.url({ workspaceId, projectId }, urlHash, filters));
  const catalog = useQuery(aiTrafficQueries.catalog({ workspaceId, projectId }));
  const botLabel = (botId: string) =>
    catalog.data?.bots.find((bot) => bot.bot_id === botId)?.label ?? words(botId);
  if (query.isLoading)
    return (
      <StateBlock kind="loading" label="Loading URL evidence…" shape={{ kind: 'facts', rows: 5 }} />
    );
  if (isUnread(query))
    return (
      <StateBlock
        kind="error"
        error={query.error}
        title="Couldn't load this page's AI traffic"
        fallback={READ_FAILED}
        onRetry={() => query.refetch()}
      />
    );
  return query.data ? (
    <>
      <StaleNotice read={query} subject="this page's AI traffic" />
      <UrlEvidence data={query.data} projectId={projectId} botLabel={botLabel} />
    </>
  ) : null;
}

type MetricRow = Readonly<{
  name: string;
  value: ReactNode;
  note?: string | null;
  link?: Readonly<{ label: string; to: string }>;
}>;

function legRow(leg: Leg): Pick<MetricRow, 'value' | 'note'> {
  if (leg.value === null) return { value: <LegAbsence leg={leg} /> };
  const notes = new Set(
    [
      leg.state === 'value' || leg.state === 'zero' ? null : legStateLabel(leg.state),
      leg.coverage && leg.coverage !== 'complete' ? coverageLabel(leg.coverage) : null,
      leg.reason ? reasonLabel(leg.reason) : null,
    ].filter((note) => note !== null),
  );
  return { value: formatCount(leg.value), note: notes.size ? [...notes].join(' · ') : null };
}

function UrlEvidence({
  data,
  projectId,
  botLabel,
}: Readonly<{
  data: UrlEvidenceData;
  projectId: string;
  botLabel: (botId: string) => string;
}>) {
  const page = data.page;
  if (!page)
    return <StateBlock kind="empty" inline message="No evidence for this path in this window." />;
  const tab = (name: string) =>
    projectDestination('/ai-traffic', new URLSearchParams({ tab: name }), projectId);
  const website = projectDestination('/site', null, projectId);
  const rows: readonly MetricRow[] = [
    {
      name: 'Search clicks',
      ...legRow(page.search_clicks),
      link: { label: 'Performance', to: projectDestination('/performance', null, projectId) },
    },
    {
      name: 'Organic search sessions',
      ...legRow(page.organic_sessions),
    },
    {
      name: 'Crawler requests',
      ...legRow(page.crawl),
      link: { label: 'Crawlers', to: tab('crawlers') },
    },
    {
      name: 'AI referral sessions',
      ...legRow(page.referrals),
      link: { label: 'Referrals', to: tab('referrals') },
    },
    {
      name: 'Key events (GA4)',
      ...legRow({ ...page.referrals, value: page.key_events }),
    },
    {
      name: 'Tracked citations',
      ...legRow(page.citations),
      link: { label: 'Visibility', to: projectDestination('/visibility', null, projectId) },
    },
    {
      name: 'Open Site health findings',
      ...legRow(page.findings),
      link: { label: 'Site health', to: website },
    },
  ];
  return (
    <>
      <Text as="p" variant="caption">
        {formatWindowDate(data.window_start)} – {formatWindowDate(data.window_end)}
      </Text>
      <FactList
        layout="record"
        label="Page record"
        facts={rows.map((row) => ({
          key: row.name,
          label: row.name,
          value: row.value,
          note: row.note,
          end: row.link ? <PanelLink to={row.link.to}>{row.link.label}</PanelLink> : null,
        }))}
      />
      <CrawlerTable rows={data.crawls} botLabel={botLabel} />
      <ReferralTable rows={data.referrals} />
      <CitationTable rows={data.citations} />
      {data.provenance.bounded ? (
        <Text as="p" variant="caption">
          Top rows shown
        </Text>
      ) : null}
    </>
  );
}

const CRAWLER_COLUMNS: readonly DataTableColumn[] = [
  { key: 'bot', label: 'Crawler', kind: 'identity' },
  { key: 'requests', label: 'Requests', kind: 'number', width: 'shortMetric' },
  { key: 'first', label: 'First seen', kind: 'date' },
  { key: 'last', label: 'Last seen', kind: 'date' },
];

function CrawlerTable({
  rows,
  botLabel,
}: Readonly<{ rows: UrlEvidenceData['crawls']; botLabel: (botId: string) => string }>) {
  if (!rows.length) return null;
  return (
    <DataTable paging={{ noun: 'crawlers' }} title="Crawlers" columns={CRAWLER_COLUMNS}>
      {rows.map((row) => (
        <TableRow key={row.bot_id}>
          <TableCell>{botLabel(row.bot_id)}</TableCell>
          <TableCell numeric>{formatCount(row.requests)}</TableCell>
          <TableCell>
            <DisplayTime value={row.first_seen} dateOnly />
          </TableCell>
          <TableCell>
            <DisplayTime value={row.last_seen} dateOnly />
          </TableCell>
        </TableRow>
      ))}
    </DataTable>
  );
}

const REFERRAL_COLUMNS: readonly DataTableColumn[] = [
  { key: 'source', label: 'AI source', kind: 'identity' },
  { key: 'sessions', label: 'Sessions', kind: 'number', width: 'shortMetric' },
  { key: 'first', label: 'First referral', kind: 'date' },
];

function ReferralTable({ rows }: Readonly<{ rows: UrlEvidenceData['referrals'] }>) {
  if (!rows.length) return null;
  return (
    <DataTable paging={{ noun: 'referrals' }} title="AI referrals" columns={REFERRAL_COLUMNS}>
      {rows.map((row) => (
        <TableRow key={row.ai_source}>
          <TableCell>{aiSourceLabel(row.ai_source)}</TableCell>
          <TableCell numeric>{formatCount(row.sessions)}</TableCell>
          <TableCell>{formatWindowDate(row.first_referral)}</TableCell>
        </TableRow>
      ))}
    </DataTable>
  );
}

const CITATION_COLUMNS: readonly DataTableColumn[] = [
  { key: 'date', label: 'Visibility run', kind: 'date' },
  { key: 'citations', label: 'Citations', kind: 'number', width: 'shortMetric' },
];

function CitationTable({ rows }: Readonly<{ rows: UrlEvidenceData['citations'] }>) {
  if (!rows.length) return null;
  return (
    <DataTable paging={{ noun: 'citations' }} title="Tracked citations" columns={CITATION_COLUMNS}>
      {rows.map((run) => (
        <TableRow key={run.audit_id}>
          <TableCell>{formatWindowDate(run.date)}</TableCell>
          <TableCell numeric>{formatCount(run.citations)}</TableCell>
        </TableRow>
      ))}
    </DataTable>
  );
}

function PanelLink({ to, children }: Readonly<{ to: string; children: ReactNode }>) {
  return (
    <TextLink asChild text="inherit">
      <Link to={to}>{children}</Link>
    </TextLink>
  );
}
export function trafficLegExplanation(leg: z.infer<typeof trafficLegSchema>, unit: string) {
  return [
    `${unit}: ${legStateLabel(leg.state)}`,
    leg.coverage && coverageLabel(leg.coverage),
    leg.reason && reasonLabel(leg.reason),
  ]
    .filter(Boolean)
    .join(' · ');
}
