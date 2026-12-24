import { useContext, useMemo, type ReactNode } from 'react';
import { useLocation } from 'react-router-dom';

import { SkillsLoading } from '@/components/agent/skills-loading';
import { PerformanceLoading } from '@/components/performance/performance-loading';
import { OverviewLoading } from '@/components/projects/overview-loading';
import { IssuesPageLoading } from '@/components/site-health/issues-summary-loading';
import { PageFrame } from '@/components/templates/page-frame';
import { ReportPage } from '@/components/templates/report-page';
import { NewChatLoading, ThreadPageLoading } from '@/components/templates/thread-page';
import type { FilterBarProps } from '@/components/ui/filter-bar';
import { RailColumns } from '@/components/ui/page-chrome';
import { RecordIdentityLoading } from '@/components/ui/record-identity';
import { HeldTabRail, HeldTabRow } from '@/components/ui/tabs';
import { PageShape, SkeletonBlock, SkeletonFrame } from '@/components/ui/skeleton-block';
import { MEDIA } from '@/lib/breakpoints';
import { heldTabLabel, isAgentPath, routeLoading } from '@/lib/navigation/app-routes';
import type { HeldTabs, RouteLoading } from '@/lib/navigation/route-types';
import { useMediaQuery } from '@/lib/use-media-query';

import { ShellContext } from './shell-context';

function PhoneBandBlocks({ rows }: Readonly<{ rows: number }>) {
  return (
    <span className="phone:contents hidden">
      {Array.from({ length: rows }, (_, row) => (
        <SkeletonBlock key={row} height="control" width="64" shape="control" />
      ))}
    </span>
  );
}

export const RESERVED_CONTROLS: FilterBarProps = { actions: <PhoneBandBlocks rows={1} /> };

const RESERVED_DATED: FilterBarProps = {
  actions: (
    <>
      <PhoneBandBlocks rows={1} />
      <span className="phone:block hidden basis-full">
        <SkeletonBlock height="4" width="48" />
      </span>
    </>
  ),
};

const RESERVED_TOOLBAR: FilterBarProps = {
  actions: (
    <>
      <PhoneBandBlocks rows={2} />
      <span className="phone:contents hidden">
        <SkeletonBlock height="control" width="60-fit" shape="control" />
        <SkeletonBlock height="control" width="24" shape="control" />
      </span>
    </>
  ),
};

const RESERVED_BANDS = { dated: RESERVED_DATED, toolbar: RESERVED_TOOLBAR } as const;

function HeldControls({ count }: Readonly<{ count: number }>) {
  return Array.from({ length: count }, (_, index) => (
    <SkeletonBlock key={index} height="control" width="28" shape="control" />
  ));
}

function HeldShell({ pathname, children }: Readonly<{ pathname: string; children: ReactNode }>) {
  const shell = useContext(ShellContext);
  const compact = useMediaQuery(MEDIA.compact);
  const agentPage = isAgentPath(pathname);
  const held = useMemo(
    () =>
      shell?.searchTrigger === null && !compact
        ? {
            ...shell,
            searchTrigger: <SkeletonBlock height="control" width="40-fit" shape="control" />,
            agentTrigger: agentPage ? null : <HeldControls count={1} />,
          }
        : null,
    [shell, compact, agentPage],
  );
  return held ? <ShellContext value={held}>{children}</ShellContext> : children;
}

export function RouteLoadingScreen() {
  const { pathname } = useLocation();
  return (
    <HeldShell pathname={pathname}>
      <RouteLoadingBody />
    </HeldShell>
  );
}

function useHeldActions(count: number | undefined) {
  const compact = useMediaQuery(MEDIA.compact);
  return count && !compact ? <HeldControls count={count} /> : undefined;
}

function RouteLoadingBody() {
  const { pathname } = useLocation();
  const loading = routeLoading(pathname);
  const actions = useHeldActions(loading.actions);
  switch (loading.kind) {
    case 'overview':
      return (
        <ReportPage actions={actions}>
          <OverviewLoading />
        </ReportPage>
      );
    case 'issues':
      return (
        <ReportPage actions={actions}>
          <IssuesPageLoading />
        </ReportPage>
      );
    case 'performance':
      return <PerformanceLoading actions={actions} />;
    case 'skills':
      return (
        <ReportPage actions={actions}>
          <SkillsLoading />
        </ReportPage>
      );
    case 'thread':
      return <ThreadPageLoading />;
    case 'new-chat':
      return <NewChatLoading />;
    case 'cards':
      return <CardsLoading loading={loading} actions={actions} />;
    default: {
      const exhaustive: never = loading;
      return exhaustive;
    }
  }
}

function CardsLoading({
  loading,
  actions,
}: Readonly<{ loading: Extract<RouteLoading, { kind: 'cards' }>; actions: ReactNode }>) {
  const location = useLocation();
  const skeleton = (
    <SkeletonFrame label="Loading…" variant="route" layout="section">
      {loading.shapes.map((shape, index) => (
        <PageShape key={index} shape={shape} />
      ))}
    </SkeletonFrame>
  );
  return (
    <PageFrame
      actions={actions}
      lead={loading.identity ? <RecordIdentityLoading label="Loading…" /> : undefined}
      tabs={loading.tabs ? <RouteTabs tabs={loading.tabs} search={location.search} /> : undefined}
      filters={reservedBand(loading.filters)}
    >
      {loading.rail ? (
        <RouteRail rail={loading.rail} search={location.search}>
          {skeleton}
        </RouteRail>
      ) : (
        skeleton
      )}
    </PageFrame>
  );
}

function reservedBand(filters: true | keyof typeof RESERVED_BANDS | undefined) {
  if (filters === undefined) return undefined;
  return filters === true ? RESERVED_CONTROLS : RESERVED_BANDS[filters];
}

function RouteRail({
  rail,
  search,
  children,
}: Readonly<{
  rail: NonNullable<Extract<RouteLoading, { kind: 'cards' }>['rail']>;
  search: string;
  children: ReactNode;
}>) {
  const value = new URLSearchParams(search).get(rail.param);
  const current = rail.items.find((item) => item.value === value) ?? rail.items[0];
  return (
    <RailColumns
      rail={<HeldTabRail labels={rail.items.map((item) => item.label)} selected={current?.label} />}
      section={current?.value === rail.fillTab ? 'fill' : 'reading'}
    >
      {children}
    </RailColumns>
  );
}

function RouteTabs({ tabs, search }: Readonly<{ tabs: HeldTabs; search: string }>) {
  return (
    <HeldTabRow
      labels={tabs.items.map((item) => item.label)}
      selected={heldTabLabel(tabs, search)}
      counted={tabs.counted}
    />
  );
}
