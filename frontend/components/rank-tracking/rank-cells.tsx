import type { RankCheck, RankKeyword } from '@citeladder/contracts/rank-tracking';

import { Absence } from '@/components/ui/absence';
import { Delta } from '@/components/ui/delta';
import { DisplayTime } from '@/components/ui/display-time';
import { StatusMark } from '@/components/ui/status-mark';

export const DEVICE_LABELS = { desktop: 'Desktop', mobile: 'Mobile' } as const;

export function RankPosition({ check }: Readonly<{ check: RankCheck }>) {
  switch (check.kind) {
    case 'not_run':
      return <Absence state="not_run" />;
    case 'failed':
      return <StatusMark tone="negative">Failed</StatusMark>;
    case 'observed':
      return check.position === null ? (
        <StatusMark tone="neutral">Not ranked</StatusMark>
      ) : (
        <>{check.position}</>
      );
    default: {
      const unreachable: never = check;
      return unreachable;
    }
  }
}

export function RankAio({ check }: Readonly<{ check: RankCheck }>) {
  if (check.kind === 'not_run') return <Absence state="not_run" />;
  if (check.kind === 'failed') return <Absence state="unavailable" />;
  switch (check.aio.kind) {
    case 'absent':
      return <StatusMark tone="neutral">No AI Overview</StatusMark>;
    case 'cited':
      return <StatusMark tone="positive">Cited</StatusMark>;
    case 'not_cited':
      return <StatusMark tone="warning">Not cited</StatusMark>;
    case 'unresolved':
      return <StatusMark tone="neutral">Sources hidden by Google</StatusMark>;
    default: {
      const unreachable: never = check.aio;
      return unreachable;
    }
  }
}

const positionOf = (check: RankCheck) => (check.kind === 'observed' ? check.position : undefined);

export function RankChange({ row }: Readonly<{ row: Pick<RankKeyword, 'latest' | 'previous'> }>) {
  if (row.latest.kind === 'failed' || row.previous.kind === 'failed')
    return <Absence state="unavailable" />;
  const latest = positionOf(row.latest);
  const previous = positionOf(row.previous);
  if (latest === undefined || previous === undefined) return <Absence state="not_run" />;
  if (latest !== null && previous !== null)
    return <Delta value={latest - previous} policy="lower-is-better" precision={0} />;
  if (latest !== null) return <StatusMark tone="positive">Entered</StatusMark>;
  if (previous !== null) return <StatusMark tone="negative">Dropped</StatusMark>;
  return <Absence state="none" />;
}

export function RankLeader({ check }: Readonly<{ check: RankCheck }>) {
  if (check.kind !== 'observed')
    return <Absence state={check.kind === 'failed' ? 'unavailable' : 'not_run'} />;
  const [leader] = check.competitors
    .flatMap((competitor) =>
      competitor.position === null ? [] : [{ ...competitor, position: competitor.position }],
    )
    .sort((left, right) => left.position - right.position);
  return leader ? <>{`${leader.name} · ${leader.position}`}</> : <Absence state="none" />;
}

export function RankChecked({ check }: Readonly<{ check: RankCheck }>) {
  return check.kind === 'not_run' ? (
    <Absence state="not_run" />
  ) : (
    <DisplayTime value={check.checked_at} dateOnly />
  );
}
