import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';

import {
  linkedPage,
  PageOpenContext,
  type PageTarget,
} from '@/components/site-health/page-open-context';
import { UrlDetail } from '@/components/site-health/url-detail';
import { Drawer } from '@/components/ui/drawer';
import { UrlText } from '@/components/ui/table';
import { siteHealthQueries } from '@/lib/api/site-health-queries';
import type { TrafficFilters } from '@/lib/api/ai-traffic';
import { pageDisplayTitle } from '@/lib/site-health/status';

export function PageDrawerHost({
  workspaceId,
  linked = null,
  onClosed,
  children,
}: Readonly<{
  workspaceId: string;
  linked?: string | null;
  onClosed?: () => void;
  children?: ReactNode;
}>) {
  const [target, setTarget] = useState<PageTarget | null>(() => linkedPage(linked));
  const [seen, setSeen] = useState(linked);
  if (linked !== seen) {
    setSeen(linked);
    setTarget(linkedPage(linked));
  }
  return (
    <PageOpenContext value={setTarget}>
      {children}
      <PageDrawer
        workspaceId={workspaceId}
        page={target}
        open={target !== null}
        title="Page"
        onClose={() => {
          setTarget(null);
          onClosed?.();
        }}
      >
        {target ? <PageTargetDetail target={target} /> : null}
      </PageDrawer>
    </PageOpenContext>
  );
}

export function PageTargetDetail({
  target,
  trafficFilters,
}: Readonly<{
  target: PageTarget;
  trafficFilters?: TrafficFilters;
}>) {
  return (
    <UrlDetail
      key={`${target.crawlId}:${target.siteUrlId}`}
      crawlId={target.crawlId}
      siteUrlId={target.siteUrlId}
      polling={target.rerun === true}
      trafficFilters={trafficFilters}
    />
  );
}

export function PageDrawer({
  workspaceId,
  page,
  open,
  title,
  onClose,
  children,
}: Readonly<{
  workspaceId: string;
  page: Pick<PageTarget, 'crawlId' | 'siteUrlId'> | null;
  open: boolean;
  title: ReactNode;
  onClose: () => void;
  children: ReactNode;
}>) {
  const detail = useQuery({
    ...siteHealthQueries.page(workspaceId, page?.crawlId ?? '', page?.siteUrlId ?? ''),
    enabled: page !== null,
  });
  return (
    <Drawer
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title={detail.data ? pageDisplayTitle(detail.data.title, detail.data.display_url) : title}
      description={detail.data ? <UrlText url={detail.data.display_url} /> : undefined}
      width="rail"
      body="dock"
    >
      {children}
    </Drawer>
  );
}
