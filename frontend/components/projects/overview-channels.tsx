import { useState, type ReactNode } from 'react';

import { CrawlLogConnections } from '@/components/ai-traffic/crawl-log-connections';
import {
  SourceOAuthNotice,
  useSourceOAuthReturn,
} from '@/components/integrations/data-source-setup';
import { SourceAction, SourceStateLabel } from '@/components/integrations/source-action';
import { useAutoOpenOnce, type ClaimAutoOpen } from '@/components/integrations/source-buttons';
import { GRANT_FAMILY } from '@/components/settings/grant-model';
import { LaunchAuditButton } from '@/components/runs/launch-audit-button';
import { ConnectButton } from '@/components/settings/integration-row-parts';
import { Absence } from '@/components/ui/absence';
import { Button } from '@/components/ui/button';
import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import { Icon } from '@/components/ui/icon';
import { ProjectLink } from '@/components/ui/project-link';
import { SkeletonBlock } from '@/components/ui/skeleton-block';
import { StatusMark } from '@/components/ui/status-mark';
import { TableCell, TableGroupRow, TableRow } from '@/components/ui/table';
import { TextLink } from '@/components/ui/text-link';
import { Text } from '@/components/ui/typography';
import type { IntegrationProvider } from '@/lib/api/integrations';
import { useDisplayTimeZone } from '@/lib/display-timezone';
import { availabilityLabel, formatDisplayShortDate, formatShortDate } from '@/lib/format';
import type {
  ChannelAction,
  ChannelGroup,
  ChannelRow,
  ChannelStamp,
  ChannelState,
  ChannelVerb,
} from '@/lib/overview/channels';
import { useWorkspaceCapability } from '@/lib/project/project-context';
import { Plus, Rocket, Upload, type IconGlyph } from '@/lib/icons';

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
      return stamp.measured === undefined || stamp.measured === stamp.days
        ? `Last ${stamp.days} days`
        : `${stamp.measured} of last ${stamp.days} days`;
    default:
      return stamp satisfies never;
  }
}

const VERB = {
  add: { text: 'Add', icon: Plus },
  run: { text: 'Run', icon: Rocket },
  import: { text: 'Import', icon: Upload },
} as const satisfies Record<ChannelVerb, Readonly<{ text: string; icon: IconGlyph }>>;

type CellActs = Readonly<{
  onConnectCrawlLogs: () => void;
  autoOpenFor: (provider: IntegrationProvider) => ClaimAutoOpen | undefined;
}>;

function ActionControl({
  action,
  absence,
  acts,
}: Readonly<{ action: ChannelAction; absence: ReactNode; acts: CellActs }>) {
  const canWrite = useWorkspaceCapability('write');
  const canManage = useWorkspaceCapability('manage_credentials');
  if (action.kind === 'launch') return <LaunchAuditButton />;
  if (action.kind === 'source')
    return (
      <SourceAction provider={action.provider} claimAutoOpen={acts.autoOpenFor(action.provider)} />
    );
  if (action.kind === 'crawl-logs')
    return canManage ? (
      <ConnectButton name="crawl logs" onConnect={acts.onConnectCrawlLogs} />
    ) : (
      absence
    );
  if (!canWrite) return absence;
  const verb = VERB[action.verb];
  return (
    <Button asChild variant="secondary">
      <ProjectLink href={action.href} aria-label={action.label}>
        <Icon icon={verb.icon} />
        {verb.text}
      </ProjectLink>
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
      if (!state.action) return <Absence state={state.absence} />;
      return state.action.kind === 'source' ? (
        <SourceStateLabel provider={state.action.provider} />
      ) : (
        <Text variant="description">{availabilityLabel(state.absence)}</Text>
      );
    default:
      return state satisfies never;
  }
}

function StateCell({ state, acts }: Readonly<{ state: ChannelState; acts: CellActs }>) {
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
        <ActionControl
          action={state.action}
          absence={<Absence state={state.absence} />}
          acts={acts}
        />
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
  const [crawlOpen, setCrawlOpen] = useState<boolean | null>(null);
  const oauth = useSourceOAuthReturn();
  const claimAutoOpen = useAutoOpenOnce();
  const acts: CellActs = {
    onConnectCrawlLogs: () => setCrawlOpen(true),
    autoOpenFor: (provider) =>
      GRANT_FAMILY[provider] === oauth.connected ? claimAutoOpen : undefined,
  };
  return (
    <>
      <SourceOAuthNotice oauth={oauth} />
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
              <StateCell state={row.state} acts={acts} />
            </TableCell>
          </TableRow>,
        ])}
      </DataTable>
      {crawlOpen === null ? null : (
        <CrawlLogConnections dialogOnly open={crawlOpen} onOpenChange={setCrawlOpen} />
      )}
    </>
  );
}
