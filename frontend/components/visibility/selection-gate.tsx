import { isUnread, StaleNotice, type RetainedRead } from '@/components/ui/retained-read';
import type { ReactNode } from 'react';
import type { UseQueryResult } from '@tanstack/react-query';

import type { Visibility } from '@citeladder/contracts';
import { isMetricsPending } from '@/lib/api/visibility-queries';
import { Notice, readErrorProps } from '@/components/ui/notice';
import { BusyRung } from '@/components/ui/rung-meter';
import { SectionStack } from '@/components/ui/section';
import { StateBlock, screenState } from '@/components/ui/state-block';

function isMeasured(data: Visibility | null): data is Visibility {
  if (data === null) return false;
  if (data.selection_mode !== 'range') return true;
  return (data.source_audit_ids?.length ?? 0) > 0;
}

export function SelectionGate({
  query,
  pending,
  children,
}: Readonly<{
  query: UseQueryResult<Visibility | null, unknown>;
  pending?: ReactNode;
  children: (selected: Visibility) => ReactNode;
}>) {
  if (query.isPending && pending) return pending;
  if (query.status === 'error' && isMetricsPending(query.error)) {
    return <Notice tone="info">Results for this run are still being prepared.</Notice>;
  }
  const state = screenState(query, {
    subject: 'the selected measurement',
    shape: { kind: 'figures' },
    hasMeasurement: isMeasured,
    notMeasured: {
      description: 'Results appear here once a run in this selection finishes measuring.',
    },
  });
  return (
    <>
      <StaleNotice read={query} subject="the selected measurement" />
      {state.kind === 'state' ? <StateBlock {...state.state} /> : children(state.data)}
    </>
  );
}

export function AnalysisRead<T>({
  query,
  subject,
  busyLabel,
  busy,
  ready,
  children,
}: Readonly<{
  query: RetainedRead;
  subject: string;
  busyLabel: string;
  busy: boolean;
  ready: T | undefined;
  children: (ready: T) => ReactNode;
}>) {
  if (isUnread(query))
    return (
      <Notice
        kind="read"
        {...readErrorProps(query)}
        title={`Couldn't load ${subject}`}
        fallback="The request failed or timed out."
      />
    );
  if (ready === undefined)
    return (
      <SectionStack aria-busy>
        <StateBlock kind="loading" shape={{ kind: 'list' }} />
        <StateBlock kind="loading" shape={{ kind: 'chart' }} />
      </SectionStack>
    );
  return (
    <div className="relative">
      <BusyRung active={busy} label={busyLabel} />
      <StaleNotice read={query} subject={subject} />
      {children(ready)}
    </div>
  );
}
