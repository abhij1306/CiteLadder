import type { crawlSourceSchema } from '@citeladder/contracts/ai-traffic';
import type { z } from 'zod';

import {
  ConnectionState,
  NameCell,
  StatusCell,
  SyncedCell,
} from '@/components/settings/integration-row-parts';
import { IconButton } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { JoinMark } from '@/components/ui/joined';
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/menu';
import { TableActionsCell, TableRow } from '@/components/ui/table';
import { Text } from '@/components/ui/typography';
import { CRAWL_LOG_SETUPS } from '@/lib/config/crawl-logs';
import { stallReasonLabel, verificationFailureLabel, words } from '@/lib/ai-traffic/vocabulary';
import { formatCount } from '@/lib/format';
import { ICONS, MoreHorizontal, PlugZap, RotateCcw, Trash2 } from '@/lib/icons';

export type CrawlSource = z.infer<typeof crawlSourceSchema>;

export type SourceHandlers = Readonly<{
  onRotate: (source: CrawlSource) => void;
  onRevoke: (source: CrawlSource) => void;
  onSetup: (id: string) => void;
}>;

export const setupLabel = (setup: string) =>
  CRAWL_LOG_SETUPS.find((option) => option.value === setup)?.label ?? words(setup);

export function StallDetail({ source }: Readonly<{ source: CrawlSource }>) {
  if (!source.stall_reason) return null;
  const { pull } = source;
  return (
    <>
      <JoinMark />
      <span>
        {stallReasonLabel(source.stall_reason)}
        {pull?.verification_failure
          ? ' ' + verificationFailureLabel(pull.verification_failure, pull)
          : ''}
      </span>
    </>
  );
}

export function TokenNote({ source }: Readonly<{ source: CrawlSource }>) {
  if (source.token_holder_left === undefined && source.kind === 'webhook')
    return (
      <Text variant="caption" wrap="words">
        Unknown whether the person who created the token still has access
      </Text>
    );
  if (!source.token_holder_left) return null;
  return (
    <Text variant="caption" tone="warning" wrap="words">
      Rotate token: the person who created it lost access
    </Text>
  );
}

export function diagnosticsText(source: CrawlSource): string {
  const counts = [
    [source.rejected_lines, 'rejected'],
    [source.overlapping_lines, 'overlapping'],
    [source.unsupported_uploads, 'unsupported uploads'],
    [source.unsupported_batches, 'unsupported batches'],
  ] as const;
  const found = counts
    .filter(([count]) => count > 0)
    .map(([count, word]) => `${formatCount(count)} ${word}`);
  return found.length ? found.join(' · ') : 'No problems';
}

export function SourceMenu({
  source,
  onRotate,
  onRevoke,
  onSetup,
}: SourceHandlers & Readonly<{ source: CrawlSource }>) {
  return (
    <Menu>
      <MenuTrigger asChild>
        <IconButton icon={MoreHorizontal} label={`${source.host} actions`} />
      </MenuTrigger>
      <MenuContent align="end">
        {source.kind === 'webhook' ? (
          <MenuItem icon={<Icon icon={RotateCcw} />} onSelect={() => onRotate(source)}>
            Rotate token
          </MenuItem>
        ) : null}
        {source.kind === 'pull' ? (
          <MenuItem icon={<Icon icon={PlugZap} />} onSelect={() => onSetup(source.id)}>
            Set up and verify
          </MenuItem>
        ) : null}
        {source.kind === 'upload' ? null : <MenuSeparator />}
        <MenuItem icon={<Icon icon={Trash2} />} danger onSelect={() => onRevoke(source)}>
          Revoke
        </MenuItem>
      </MenuContent>
    </Menu>
  );
}

function sourceState(source: CrawlSource) {
  const active = source.state === 'active';
  return {
    look: active && source.connection === 'connected' ? 'connected' : 'warning',
    label: words(active ? source.connection : source.state),
  } as const;
}

export function CrawlSourceRows({
  items,
  canManage,
  ...handlers
}: SourceHandlers & Readonly<{ items: readonly CrawlSource[]; canManage: boolean }>) {
  return items
    .filter((source) => source.status === 'active')
    .map((source) => {
      const state = sourceState(source);
      return (
        <TableRow key={source.id} data-testid={`crawl-source-row-${source.id}`}>
          <NameCell
            icon={<Icon icon={ICONS.aiTraffic} tone="ink-2" />}
            name={source.host}
            detail={setupLabel(source.setup)}
            note={<TokenNote source={source} />}
          />
          <StatusCell>
            <ConnectionState look={state.look}>{state.label}</ConnectionState>
          </StatusCell>
          <SyncedCell value={source.last_accepted_batch} />
          <TableActionsCell>
            {canManage ? <SourceMenu source={source} {...handlers} /> : null}
          </TableActionsCell>
        </TableRow>
      );
    });
}
