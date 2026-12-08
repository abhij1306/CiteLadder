import { LaunchAuditButton } from '@/components/runs/launch-audit-button';
import { Absence } from '@/components/ui/absence';
import { Button } from '@/components/ui/button';
import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import { ProjectLink } from '@/components/ui/project-link';
import { SkeletonBlock } from '@/components/ui/skeleton-block';
import { StatusMark } from '@/components/ui/status-mark';
import { TableCell, TableGroupRow, TableRow } from '@/components/ui/table';
import { TextLink } from '@/components/ui/text-link';
import { Text } from '@/components/ui/typography';
import { useDisplayTimeZone } from '@/lib/display-timezone';
import { availabilityLabel, formatDisplayShortDate, formatShortDate } from '@/lib/format';
import type {
  ChannelAction,
  ChannelGroup,
  ChannelRow,
  ChannelStamp,
  ChannelState,
} from '@/lib/overview/channels';
import { useWorkspaceCapability } from '@/lib/project/project-context';

const GROUP_LABEL = {
  ai: 'AI engines',
  web: 'Website and search',
} as const satisfies Record<ChannelGroup, string>;

function columns(brand: string): readonly DataTableColumn[] {
  return [
    { key: 'channel', label: 'Channel', kind: 'identity' },
    { key: 'measure', label: 'Measure', width: 'category', priority: 'low' },
    { key: 'brand', label: brand, kind: 'value', width: 'category' },
    { key: 'state', label: 'State', width: 'button' },
  ];
}

function StampText({ stamp }: Readonly<{ stamp: ChannelStamp }>) {
  const timeZone = useDisplayTimeZone();
  switch (stamp.kind) {
    case 'at':
      return `${stamp.verb} ${formatDisplayShortDate(stamp.at, timeZone)}`;
    case 'day':
      return `${stamp.verb} ${formatShortDate(stamp.day)}`;
    case 'window':
      return `Last ${stamp.days} days`;
    default:
      return stamp satisfies never;
  }
}

function ActionControl({ action }: Readonly<{ action: ChannelAction }>) {
  const canWrite = useWorkspaceCapability('write');
  if (action.kind === 'launch') return <LaunchAuditButton />;
  if (!canWrite) return null;
  return (
    <Button asChild variant="secondary">
      <ProjectLink href={action.href}>{action.label}</ProjectLink>
    </Button>
  );
}

function ValueCell({ state }: Readonly<{ state: ChannelState }>) {
  switch (state.kind) {
    case 'loading':
      return <SkeletonBlock width="1/2" />;
    case 'failed':
      return <Absence state="unavailable" />;
    case 'live':
      return state.leader ? (
        <span>
          {state.value}{' '}
          <Text as="span" variant="description">
            vs {state.leader}
          </Text>
        </span>
      ) : (
        state.value
      );
    case 'working':
      return <Absence state="not_run" label={state.label} />;
    case 'missing':
      return state.action ? (
        <Text variant="description">{availabilityLabel(state.absence)}</Text>
      ) : (
        <Absence state={state.absence} />
      );
    default:
      return state satisfies never;
  }
}

function StateCell({ state }: Readonly<{ state: ChannelState }>) {
  switch (state.kind) {
    case 'live':
      return (
        <StatusMark tone="positive">
          <StampText stamp={state.stamp} />
        </StatusMark>
      );
    case 'working':
      return <StatusMark tone="info">{state.label}</StatusMark>;
    case 'missing':
      return state.action ? (
        <ActionControl action={state.action} />
      ) : (
        <Absence state={state.absence} />
      );
    case 'loading':
      return <SkeletonBlock width="1/2" />;
    case 'failed':
      return <Absence state="unavailable" />;
    default:
      return state satisfies never;
  }
}

export function OverviewChannels({
  brand,
  rows,
}: Readonly<{ brand: string; rows: readonly ChannelRow[] }>) {
  const shown = columns(brand);
  return (
    <DataTable title={`Where buyers find ${brand}`} columns={shown}>
      {rows.flatMap((row, index) => [
        rows[index - 1]?.group === row.group ? null : (
          <TableGroupRow key={`group-${row.group}`} span={shown.length}>
            <Text as="span" variant="caption-strong">
              {GROUP_LABEL[row.group]}
            </Text>
          </TableGroupRow>
        ),
        <TableRow key={row.key} data-channel={row.key}>
          <TableCell nested branch={rows[index + 1]?.group === row.group ? 'mid' : 'last'}>
            <TextLink href={row.href} underline="hover" text="inherit">
              {row.channel}
            </TextLink>
          </TableCell>
          <TableCell>{row.measure}</TableCell>
          <TableCell>
            <ValueCell state={row.state} />
          </TableCell>
          <TableCell>
            <StateCell state={row.state} />
          </TableCell>
        </TableRow>,
      ])}
    </DataTable>
  );
}
