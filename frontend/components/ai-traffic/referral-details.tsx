import { SearchX } from '@/lib/icons';
import type { AiReferrals } from '@/lib/api/ai-traffic';
import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import { useState } from 'react';
import { Pressable } from '@/components/ui/pressable';
import { TableCell, TableRow, UrlText } from '@/components/ui/table';
import { TextLink } from '@/components/ui/text-link';
import { useProjectScope } from '@/lib/project/active-project-scope';
import { formatAmount, formatCount, formatPercent, ownOrigin } from '@/lib/format';
import { aiSourceLabel } from '@/lib/ai-traffic/series';
import { reasonLabel } from '@/lib/ai-traffic/vocabulary';
import { Absence } from '@/components/ui/absence';
import { TrafficPageDrawer } from './traffic-page-drawer';
import { Notice } from '@/components/ui/notice';
import { Text } from '@/components/ui/typography';

const COMPARISON_COLUMNS: readonly DataTableColumn[] = [
  { key: 'channel', kind: 'identity', label: 'Channel' },
  { key: 'sessions', label: 'Sessions', width: 'figure', kind: 'number' },
  { key: 'engagement', label: 'Engagement rate', width: 'metric', kind: 'number' },
  { key: 'key-events', label: 'Key events', width: 'figure', kind: 'number' },
];
function landingColumns(currency: string | null): DataTableColumn[] {
  return [
    { key: 'path', label: 'Landing path', kind: 'identity' },
    { key: 'source', label: 'Source', width: 'status' },
    { key: 'sessions', label: 'Sessions', width: 'figure', kind: 'number' },
    { key: 'key-events', label: 'Key events', width: 'figure', kind: 'number' },
    {
      key: 'revenue',
      label: `Purchase revenue (${currency ?? 'currency unavailable'})`,
      width: 'metric',
      kind: 'number',
    },
    { key: 'quality', label: 'Quality', kind: 'text' },
  ];
}

export function ReferralComparison({ data }: Readonly<{ data: AiReferrals }>) {
  return (
    <DataTable title="Property-wide channel comparison" columns={COMPARISON_COLUMNS}>
      {data.channel_comparison.map((r) => (
        <TableRow key={r.channel}>
          <TableCell>{r.channel}</TableCell>
          <TableCell numeric>
            <Measure value={r.sessions} format={formatCount} />
          </TableCell>
          <TableCell numeric>
            <Measure value={r.engagement_rate} format={formatPercent} />
          </TableCell>
          <TableCell numeric>
            <Measure value={r.key_events} format={formatCount} />
          </TableCell>
        </TableRow>
      ))}
    </DataTable>
  );
}
function listedPages({ landing_page_count: total, landing_pages: { length } }: AiReferrals) {
  if (total === undefined) return ' · Total landing pages: unknown';
  if (total <= length) return null;
  return ` · Showing the ${formatCount(length)} with the most sessions of ${formatCount(total)}`;
}

export function ReferralLandingPages({ data }: Readonly<{ data: AiReferrals }>) {
  return (
    <DataTable
      paging={{ noun: 'landing pages' }}
      title="AI referral landing pages"
      description={
        <>
          {data.reporting_timezone ?? 'Timezone unavailable'} ·{' '}
          {data.unattributed_landing === null
            ? 'Unidentified landing pages: unavailable'
            : `${formatCount(data.unattributed_landing)} sessions with an unidentified landing page`}
          {listedPages(data)}
        </>
      }
      columns={landingColumns(data.currency_code)}
      state={
        data.landing_pages.length
          ? undefined
          : {
              kind: 'empty',
              icon: SearchX,
              heading: 'No identifiable AI referral landing pages in this report',
            }
      }
    >
      {data.landing_pages.map((r) => (
        <TableRow key={r.url_hash + r.ai_source}>
          <TableCell>
            <LandingPath row={r} data={data} />
          </TableCell>
          <TableCell>{aiSourceLabel(r.ai_source)}</TableCell>
          <TableCell numeric>
            <Measure value={r.sessions} format={formatCount} />
          </TableCell>
          <TableCell numeric>
            <Measure value={r.key_events} format={formatCount} />
          </TableCell>
          <TableCell numeric>
            <Measure
              value={r.purchase_revenue}
              format={(v) => formatAmount(v, data.currency_code)}
            />
          </TableCell>
          <TableCell>
            {r.analytics_quality.map(reasonLabel).join('; ') || 'No quality flags'}
          </TableCell>
        </TableRow>
      ))}
    </DataTable>
  );
}
function LandingPath({
  row,
  data,
}: Readonly<{ row: AiReferrals['landing_pages'][number]; data: AiReferrals }>) {
  const { project } = useProjectScope();
  const [open, setOpen] = useState(false);
  return (
    <>
      <TextLink asChild text="inherit" underline="hover">
        <Pressable
          onClick={() => setOpen(true)}
          box="row"
          aria-label={`View AI traffic for ${row.canonical_url}`}
        >
          <UrlText
            url={row.canonical_url}
            origin={ownOrigin(row.canonical_url, project.website_url)}
          />
        </Pressable>
      </TextLink>
      <TrafficPageDrawer
        urlHash={open ? row.url_hash : null}
        onClose={() => setOpen(false)}
        filters={{ start_date: data.window_start, end_date: data.window_end }}
      />
    </>
  );
}

export function ReferralQuality({ data }: Readonly<{ data: AiReferrals }>) {
  const flags = [
    ...new Set(
      Object.values(data.analytics_quality).flatMap((days) => days.flatMap((d) => d.flags)),
    ),
  ];
  return flags.length ? (
    <Notice tone="info">GA4 quality: {flags.map(reasonLabel).join('; ')}.</Notice>
  ) : null;
}
export function Measure({
  value,
  format,
}: Readonly<{ value: number | null; format: (value: number) => string }>) {
  if (value === null) return <Absence state="not_measured" />;
  return (
    <Text variant="body" numeric>
      {format(value)}
    </Text>
  );
}
