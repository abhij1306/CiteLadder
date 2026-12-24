import { isUnread, StaleNotice } from '@/components/ui/retained-read';
import { useState } from 'react';
import { useMutation, useQuery, type UseQueryResult } from '@tanstack/react-query';

import type { RankCadence, RankTracking } from '@citeladder/contracts/rank-tracking';

import { ReportPage } from '@/components/templates/report-page';
import { AreaChart } from '@/components/ui/area-chart';
import { Button } from '@/components/ui/button';
import { FigureStrip, type FigureSegment } from '@/components/ui/figure-strip';
import { Icon } from '@/components/ui/icon';
import { MastheadPrimary } from '@/components/ui/masthead-actions';
import { readErrorProps } from '@/components/ui/notice';
import { Section, SectionHeader, SectionStack, SectionTitle } from '@/components/ui/section';
import { Select } from '@/components/ui/select';
import { StateBlock } from '@/components/ui/state-block';
import { useToast } from '@/components/ui/toast';
import { mutationNoticeForError } from '@/lib/api/mutation-notice';
import type { ProjectScope } from '@/lib/api/query-keys/scope';
import { rankMutations, rankQueries } from '@/lib/api/rank-tracking';
import { formatCount, formatMean, formatShortDate } from '@/lib/format';
import { Plus, Upload } from '@/lib/icons';
import { useProjectScope } from '@/lib/project/active-project-scope';
import { useWorkspaceCapability } from '@/lib/project/project-scope';

import { RankHistoryDrawer } from './rank-history-drawer';
import { KeywordDrawer, type KeywordIntent } from './rank-keyword-drawer';
import { RankKeywordTable } from './rank-keyword-table';

type Cadence = RankCadence | 'off';

const CADENCES = [
  { value: 'off', label: 'Checks: Off' },
  { value: 'daily', label: 'Checks: Daily' },
  { value: 'weekly', label: 'Checks: Weekly' },
  { value: 'monthly', label: 'Checks: Monthly' },
] as const satisfies readonly { value: Cadence; label: string }[];

export function RankTrackingScreen() {
  const { workspaceId, projectId } = useProjectScope();
  const scope = { workspaceId, projectId };
  const read = useQuery(rankQueries.read(scope));
  const [intent, setIntent] = useState<KeywordIntent | null>(null);
  const [keywordId, setKeywordId] = useState<string | null>(null);
  const data = read.data;
  const opened = data?.keywords.find((row) => row.id === keywordId)?.latest;
  const version = opened && opened.kind !== 'not_run' ? opened.checked_at : 'not_run';
  return (
    <ReportPage
      actions={data ? <RankActions scope={scope} data={data} onAdd={setIntent} /> : undefined}
    >
      <SectionStack>
        <RankBody read={read} onAdd={setIntent} onOpen={setKeywordId} />
      </SectionStack>
      {data ? (
        <KeywordDrawer
          scope={scope}
          intent={intent}
          markets={data.markets}
          onClose={() => setIntent(null)}
        />
      ) : null}
      <RankHistoryDrawer
        scope={scope}
        keywordId={keywordId}
        version={version}
        onClose={() => setKeywordId(null)}
      />
    </ReportPage>
  );
}

function RankActions({
  scope,
  data,
  onAdd,
}: Readonly<{ scope: ProjectScope; data: RankTracking; onAdd: (intent: KeywordIntent) => void }>) {
  const { notify } = useToast();
  const mayRun = useWorkspaceCapability('run');
  const mayWrite = useWorkspaceCapability('write');
  const schedule = useMutation(rankMutations.schedule(scope));
  const run = useMutation(rankMutations.run(scope));
  const failed = (action: string) => (error: unknown) =>
    notify(`Couldn't ${action}`, mutationNoticeForError(error, { action }).message, {
      tone: 'negative',
    });
  return (
    <>
      <Select<Cadence>
        ariaLabel="Rank check schedule"
        value={data.schedule?.enabled ? data.schedule.cadence : 'off'}
        options={CADENCES}
        disabled={!mayWrite || schedule.isPending}
        onValueChange={(cadence) =>
          schedule.mutate(
            { cadence: cadence === 'off' ? null : cadence },
            { onError: failed('save the schedule') },
          )
        }
      />
      {mayWrite ? (
        <>
          <Button variant="secondary" onClick={() => onAdd('import')}>
            <Icon icon={Upload} />
            Import CSV
          </Button>
          {data.keywords.length ? (
            <Button variant="secondary" onClick={() => onAdd('add')}>
              <Icon icon={Plus} />
              Add keywords
            </Button>
          ) : null}
        </>
      ) : null}
      {mayRun ? (
        <MastheadPrimary>
          <Button
            variant="primary"
            disabled={data.running || !data.keywords.length}
            pending={run.isPending}
            onClick={() => run.mutate(undefined, { onError: failed('start the check') })}
          >
            Check now
          </Button>
        </MastheadPrimary>
      ) : null}
    </>
  );
}

function RankBody({
  read,
  onAdd,
  onOpen,
}: Readonly<{
  read: UseQueryResult<RankTracking>;
  onAdd: (intent: KeywordIntent) => void;
  onOpen: (keywordId: string) => void;
}>) {
  const mayWrite = useWorkspaceCapability('write');
  if (read.isPending)
    return <StateBlock kind="loading" label="Loading rank tracking" shape={{ kind: 'figures' }} />;
  if (isUnread(read))
    return (
      <StateBlock
        kind="error"
        {...readErrorProps(read)}
        title="Couldn't load rank tracking"
        fallback="The request failed or timed out."
      />
    );
  const data = read.data;
  if (!data.keywords.length)
    return (
      <>
        <StaleNotice read={read} subject="rank tracking" />
        <StateBlock
          kind="empty"
          heading="No tracked keywords"
          action={
            mayWrite ? (
              <Button onClick={() => onAdd('add')}>
                <Icon icon={Plus} />
                Add keywords
              </Button>
            ) : undefined
          }
        />
      </>
    );
  return (
    <>
      <StaleNotice read={read} subject="rank tracking" />
      <RankFigures data={data} />
      {data.trend.length ? <RankTrend data={data} /> : null}
      <RankKeywordTable data={data} onOpen={onOpen} />
    </>
  );
}

function overviewFigure(
  summary: RankTracking['summary'],
  unmeasured: 'unavailable' | 'not_run',
): FigureSegment {
  const figure = { key: 'aio', label: 'Cited in AI Overview' };
  const readable = summary.aio_shown - (summary.aio_unresolved ?? 0);
  if (readable > 0)
    return { ...figure, value: `${formatCount(summary.aio_cited)} of ${formatCount(readable)}` };
  if (summary.aio_shown > 0) return { ...figure, value: null, missingState: 'unavailable' };
  if (summary.observed === 0) return { ...figure, value: null, missingState: unmeasured };
  return { ...figure, value: null, missingState: 'none', missingLabel: 'No AI Overview' };
}

function RankFigures({ data }: Readonly<{ data: RankTracking }>) {
  const { summary } = data;
  const measured = summary.observed > 0;
  const unmeasured = summary.failed > 0 ? 'unavailable' : 'not_run';
  const segments: FigureSegment[] = [
    { key: 'tracked', label: 'Keywords', value: formatCount(summary.tracked) },
    measured
      ? {
          key: 'top',
          label: `In top ${data.top_position}`,
          value: `${formatCount(summary.in_top)} of ${formatCount(summary.observed)}`,
        }
      : {
          key: 'top',
          label: `In top ${data.top_position}`,
          value: null,
          missingState: unmeasured,
        },
    summary.average_position === null
      ? {
          key: 'average',
          label: 'Average position',
          value: null,
          missingState: measured ? 'none' : unmeasured,
          missingLabel: measured ? 'Not ranked' : undefined,
        }
      : { key: 'average', label: 'Average position', value: formatMean(summary.average_position) },
    overviewFigure(summary, unmeasured),
    { key: 'not_run', label: 'Not run yet', value: formatCount(summary.not_run) },
  ];
  return <FigureStrip label="Rank tracking figures" segments={segments} />;
}

function RankTrend({ data }: Readonly<{ data: RankTracking }>) {
  return (
    <Section aria-labelledby="rank-average">
      <SectionHeader>
        <SectionTitle id="rank-average">Average position</SectionTitle>
      </SectionHeader>
      <AreaChart
        label="Average position across ranked keywords by day"
        name="Average position"
        data={data.trend.map((point) => ({
          label: formatShortDate(point.date),
          value: point.average_position,
        }))}
        yFormat={formatMean}
        you={false}
      />
    </Section>
  );
}
