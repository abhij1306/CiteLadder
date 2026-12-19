import { useSyncExternalStore } from 'react';
import type { AnalyticsResult } from '@citeladder/contracts/mcp-app';
import { Card, Note } from './card';
import { OverviewCard, SiteHealthCard, SourcesCard } from './cards';
import type { Controller } from './controller';
import { TrendsCard } from './trend-card';

function ResultCard({
  result,
  openLink,
}: Readonly<{ result: AnalyticsResult; openLink: (url: string) => void }>) {
  const { selection, evidence } = result;
  const link = { href: result.links.application, open: openLink };
  switch (selection.view) {
    case 'overview':
      return <OverviewCard evidence={evidence} selection={selection} link={link} />;
    case 'trends':
      return <TrendsCard evidence={evidence} selection={selection} link={link} />;
    case 'sources':
      return <SourcesCard evidence={evidence} selection={selection} link={link} />;
    case 'site_health':
      return <SiteHealthCard evidence={evidence} link={link} />;
    default:
      return selection.view satisfies never;
  }
}

export function Analytics({
  controller,
  openLink,
}: Readonly<{ controller: Controller; openLink: (url: string) => void }>) {
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  switch (state.kind) {
    case 'loading':
      return (
        <Card title="CiteLadder">
          <Note>Loading CiteLadder evidence…</Note>
        </Card>
      );
    case 'failed':
      return (
        <Card title="CiteLadder">
          <Note alert>{state.message}</Note>
        </Card>
      );
    case 'shown':
      return <ResultCard result={state.result} openLink={openLink} />;
    default:
      return state satisfies never;
  }
}
