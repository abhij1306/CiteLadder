import { isUnread, StaleNotice } from '@/components/ui/retained-read';
import { useMutation, useQuery } from '@tanstack/react-query';

import type { RankHistory } from '@citeladder/contracts/rank-tracking';

import { AreaChart } from '@/components/ui/area-chart';
import { Button } from '@/components/ui/button';
import { DataTable, type DataTableColumn } from '@/components/ui/data-table';
import { Drawer } from '@/components/ui/drawer';
import { Stack } from '@/components/ui/layout';
import { readErrorProps } from '@/components/ui/notice';
import { StateBlock } from '@/components/ui/state-block';
import { TableCell, TableRow } from '@/components/ui/table';
import { useToast } from '@/components/ui/toast';
import { mutationNoticeForError } from '@/lib/api/mutation-notice';
import type { ProjectScope } from '@/lib/api/query-keys/scope';
import { rankMutations, rankQueries } from '@/lib/api/rank-tracking';
import { formatCount, formatShortDate } from '@/lib/format';
import { useWorkspaceCapability } from '@/lib/project/project-scope';

import { DEVICE_LABELS, RankAio, RankChecked, RankLeader, RankPosition } from './rank-cells';

const COLUMNS = [
  { key: 'checked', label: 'Checked', kind: 'date' },
  { key: 'position', label: 'Position', kind: 'number', width: 'metric' },
  { key: 'aio', label: 'AI Overview', kind: 'status', width: 'category' },
  { key: 'leader', label: 'Top competitor', width: 'name' },
] as const satisfies readonly DataTableColumn[];

export function RankHistoryDrawer({
  scope,
  keywordId,
  version,
  onClose,
}: Readonly<{
  scope: ProjectScope;
  keywordId: string | null;
  version: string;
  onClose: () => void;
}>) {
  return (
    <Drawer
      open={keywordId !== null}
      onOpenChange={(open) => (open ? undefined : onClose())}
      title="Keyword history"
      width="wide"
    >
      {keywordId ? (
        <HistoryBody scope={scope} keywordId={keywordId} version={version} onRemoved={onClose} />
      ) : null}
    </Drawer>
  );
}

function HistoryBody({
  scope,
  keywordId,
  version,
  onRemoved,
}: Readonly<{ scope: ProjectScope; keywordId: string; version: string; onRemoved: () => void }>) {
  const history = useQuery(rankQueries.history(scope, keywordId, version));
  if (history.isPending) return <StateBlock kind="loading" label="Loading keyword history" />;
  if (isUnread(history))
    return (
      <StateBlock
        kind="error"
        {...readErrorProps(history)}
        title="Couldn't load the keyword history"
        fallback="The request failed or timed out."
      />
    );
  return (
    <>
      <StaleNotice read={history} subject="the keyword history" />
      <HistoryView scope={scope} data={history.data} onRemoved={onRemoved} />
    </>
  );
}

function emptyTrend(checks: RankHistory['checks']) {
  if (checks.some((check) => check.kind === 'observed')) return 'Not ranked';
  return checks.length ? 'Unavailable' : 'Not run yet';
}

function HistoryView({
  scope,
  data,
  onRemoved,
}: Readonly<{ scope: ProjectScope; data: RankHistory; onRemoved: () => void }>) {
  const { notify } = useToast();
  const mayWrite = useWorkspaceCapability('write');
  const remove = useMutation(rankMutations.remove(scope));
  const { keyword } = data;
  return (
    <Stack gap="section">
      <AreaChart
        label={`Position for ${keyword.keyword}, ${keyword.market.label}, ${DEVICE_LABELS[keyword.device]}`}
        name="Position"
        data={data.trend.map((point) => ({
          label: formatShortDate(point.date),
          value: point.average_position,
        }))}
        yFormat={formatCount}
        you={false}
        empty={emptyTrend(data.checks)}
      />
      <DataTable paging={{ noun: 'checks' }} label="Checks" columns={COLUMNS}>
        {data.checks.map((check) => (
          <TableRow key={check.checked_at}>
            <TableCell>
              <RankChecked check={check} />
            </TableCell>
            <TableCell numeric>
              <RankPosition check={check} />
            </TableCell>
            <TableCell>
              <RankAio check={check} />
            </TableCell>
            <TableCell>
              <RankLeader check={check} />
            </TableCell>
          </TableRow>
        ))}
      </DataTable>
      {mayWrite ? (
        <Button
          variant="secondary"
          pending={remove.isPending}
          onClick={() =>
            remove.mutate(keyword.id, {
              onSuccess: onRemoved,
              onError: (error) =>
                notify(
                  "Couldn't stop tracking",
                  mutationNoticeForError(error, { action: 'stop tracking the keyword' }).message,
                  { tone: 'negative' },
                ),
            })
          }
        >
          Stop tracking
        </Button>
      ) : null}
    </Stack>
  );
}
