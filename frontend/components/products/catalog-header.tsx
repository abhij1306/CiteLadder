import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { TextLink } from '@/components/ui/text-link';
import { Plus, RefreshCw, Rocket } from '@/lib/icons';
import { followCatalogAnalysis } from '@/lib/api/commerce';
import { siteHealthMutations, siteHealthQueries } from '@/lib/api/site-health-queries';
import { pluralCount } from '@/lib/format';
import { useOnSettle } from '@/lib/jobs/use-on-settle';
import { useWorkspaceCapability } from '@/lib/project/project-context';
import { crawlPollInterval } from '@/lib/site-health/status';

import type { CommerceProjection } from '@citeladder/contracts/commerce-suite';

import { AddProductsDialog } from './add-products-dialog';
import type { CommerceQueries } from './commerce-queries';
import { Notice } from '@/components/ui/notice';

const REFRESH = {
  crawl: { label: 'Run Site health crawl', icon: Rocket, name: undefined },
  refresh: { label: 'Refresh', icon: RefreshCw, name: 'Refresh from Site health' },
} as const;

export function useCatalogHeader({
  workspaceId,
  projectId,
  query,
  projection,
  tableReadFailed = false,
}: Readonly<{
  workspaceId: string;
  projectId: string;
  query: CommerceQueries['catalog'];
  projection: CommerceProjection | undefined;
  tableReadFailed?: boolean;
}>) {
  const dashboard = useQuery({
    ...siteHealthQueries.dashboard({ workspaceId, projectId }),
    refetchInterval: (state) => {
      const crawl = state.state.data?.crawl;
      return crawl ? crawlPollInterval(crawl) : false;
    },
  });
  useFollowCatalogAnalysis({
    workspaceId,
    projectId,
    analyzed: dashboard.data?.crawl?.analyzed_count,
    catalog: query,
  });
  const [adding, setAdding] = useState(false);
  const discover = useMutation(siteHealthMutations.createCrawl(workspaceId));
  const startDiscovery = () =>
    discover.mutate({ project_id: projectId }, { onSuccess: () => void query.refetch() });
  const noCrawl = dashboard.isSuccess && !dashboard.data.crawl;
  const retryReads = () => void Promise.all([dashboard.refetch(), query.refetch()]);
  const refresh = () => (noCrawl ? startDiscovery() : retryReads());
  const unconfirmed = businessModelUnconfirmed(projection);
  const canRun = useWorkspaceCapability('run');
  const refreshBusy = discover.isPending || dashboard.isPending;
  const shown = REFRESH[noCrawl ? 'crawl' : 'refresh'];
  const refreshContent = (
    <>
      <Icon icon={shown.icon} />
      {shown.label}
    </>
  );
  const dialog = canRun ? (
    <AddProductsDialog
      workspaceId={workspaceId}
      projectId={projectId}
      open={adding}
      onOpenChange={setAdding}
    />
  ) : null;
  const refreshNotice = (
    <CatalogNotices
      refreshError={discover.error ?? (tableReadFailed ? null : dashboard.error)}
      onRefresh={refresh}
    />
  );
  return {
    retryReads,
    actions: (
      <>
        {canRun ? (
          <Button variant="secondary" onClick={() => setAdding(true)}>
            <Icon icon={Plus} />
            Add products
          </Button>
        ) : null}
        {canRun || !noCrawl ? (
          <Button
            variant="secondary"
            disabled={refreshBusy}
            onClick={refresh}
            aria-label={shown.name}
          >
            {refreshContent}
          </Button>
        ) : null}
        {dialog}
      </>
    ),
    empty: {
      dialog,
      actions: canRun ? (
        <>
          <Button onClick={() => setAdding(true)}>
            <Icon icon={Plus} />
            Add products
          </Button>
          <Button variant="quiet" disabled={refreshBusy} onClick={refresh} aria-label={shown.name}>
            {refreshContent}
          </Button>
        </>
      ) : null,
      notices: refreshNotice,
      businessModelUnconfirmed: unconfirmed,
    },
    notices: (
      <>
        {refreshNotice}
        <ProjectionNotice projection={projection} />
        {unconfirmed ? (
          <Notice tone="warning" title="Business model unconfirmed">
            Pages from the Site health crawl become catalog products once your business model is
            confirmed as one that sells products. <ConfirmBusinessModelLink />
          </Notice>
        ) : null}
      </>
    ),
  };
}

function useFollowCatalogAnalysis({
  workspaceId,
  projectId,
  analyzed,
  catalog,
}: Readonly<{
  workspaceId: string;
  projectId: string;
  analyzed: number | undefined;
  catalog: Pick<CommerceQueries['catalog'], 'data' | 'dataUpdatedAt'>;
}>) {
  const client = useQueryClient();
  const readAt = catalog.dataUpdatedAt;
  const following = analyzed !== undefined && catalog.data !== undefined;
  useOnSettle(following ? `${workspaceId}:${projectId}:${analyzed}:${readAt}` : null, () => {
    if (analyzed !== undefined) {
      followCatalogAnalysis(client, { workspaceId, projectId }, { readAt, analyzed });
    }
  });
}

function ProjectionNotice({
  projection,
}: Readonly<{ projection: CommerceProjection | undefined }>) {
  return (
    <>
      {projection?.in_flight ? (
        <Notice title={`Reading ${pluralCount(projection.in_flight, 'crawl')} into the catalog`} />
      ) : null}
      {projection?.failed ? (
        <Notice tone="warning" title="The latest crawl could not be read into the catalog" />
      ) : null}
    </>
  );
}

function businessModelUnconfirmed(projection: CommerceProjection | undefined): boolean {
  return projection?.applicability === 'unknown' && !projection.in_flight && !projection.failed;
}

export function ConfirmBusinessModelLink() {
  return (
    <TextLink href="/agent/context?tab=map" text="inherit">
      Confirm your business model in Context
    </TextLink>
  );
}

function CatalogNotices({
  refreshError,
  onRefresh,
}: Readonly<{
  refreshError: unknown;
  onRefresh: () => void;
}>) {
  if (!refreshError) return null;
  return (
    <Notice
      kind="mutation"
      error={refreshError}
      act="refresh Site health progress"
      recovery={
        <Button type="button" variant="secondary" onClick={onRefresh}>
          <Icon icon={RefreshCw} />
          Refresh again
        </Button>
      }
    />
  );
}
