import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';

import { UrlTraffic } from '@/components/ai-traffic/url-panel';
import { PageDrawer, PageTargetDetail } from '@/components/site-health/page-drawer';
import { TrafficOnlyView } from '@/components/site-health/page-drawer-view';
import { PageOpenContext, type PageTarget } from '@/components/site-health/page-open-context';
import { Button } from '@/components/ui/button';
import { DrawerPane } from '@/components/ui/drawer';
import { Icon } from '@/components/ui/icon';
import { StateBlock } from '@/components/ui/state-block';
import { UrlText } from '@/components/ui/table';
import { aiTrafficQueries, type TrafficFilters } from '@/lib/api/ai-traffic';
import { PanelRightOpen } from '@/lib/icons';
import { useProjectScope } from '@/lib/project/active-project-scope';

const NO_FILTERS: Readonly<TrafficFilters> = {};

export function TrafficPageDrawer({
  urlHash,
  filters = NO_FILTERS,
  onClose,
}: Readonly<{ urlHash: string | null; filters?: TrafficFilters; onClose: () => void }>) {
  const { workspaceId, projectId } = useProjectScope();
  const query = useQuery(aiTrafficQueries.url({ workspaceId, projectId }, urlHash, filters));
  const [opened, setOpened] = useState<PageTarget | null>(null);
  const [seen, setSeen] = useState(urlHash);
  if (urlHash !== seen) {
    setSeen(urlHash);
    setOpened(null);
  }
  const site = query.data?.site_page;
  const target = opened ?? (site ? { crawlId: site.crawl_id, siteUrlId: site.site_url_id } : null);
  const path = query.data?.page?.display_path;
  let body: ReactNode = null;
  if (urlHash && query.isLoading)
    body = (
      <DrawerPane>
        <StateBlock kind="loading" label="Loading page…" shape={{ kind: 'facts', rows: 5 }} />
      </DrawerPane>
    );
  else if (target) body = <PageTargetDetail target={target} trafficFilters={filters} />;
  else if (urlHash)
    body = <TrafficOnlyView traffic={<UrlTraffic urlHash={urlHash} filters={filters} />} />;
  return (
    <PageOpenContext value={setOpened}>
      <PageDrawer
        workspaceId={workspaceId}
        page={target}
        open={urlHash !== null}
        title={path ? <UrlText url={path} /> : 'Page'}
        onClose={onClose}
      >
        {body}
      </PageDrawer>
    </PageOpenContext>
  );
}

export function TrafficUrlButton({
  urlHash,
  filters = NO_FILTERS,
  label,
  children = 'View AI traffic',
}: Readonly<{
  urlHash: string;
  filters?: TrafficFilters;
  label?: string;
  children?: ReactNode;
}>) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="quiet" onClick={() => setOpen(true)} aria-label={label} box="full">
        <Icon icon={PanelRightOpen} />
        {children}
      </Button>
      <TrafficPageDrawer
        urlHash={open ? urlHash : null}
        onClose={() => setOpen(false)}
        filters={filters}
      />
    </>
  );
}
