import { useState } from 'react';

import { ActionButton, ACTIONS } from '@/components/ui/actions';
import { Button } from '@/components/ui/button';
import { Icon } from '@/components/ui/icon';
import { StateBlock } from '@/components/ui/state-block';
import { Plug, Unplug } from '@/lib/icons';
import { useWorkspaceCapability } from '@/lib/project/project-context';
import { useStartConnect } from '@/components/integrations/data-source-setup';
import { CrawlLogConnections } from './crawl-log-connections';

export function TrafficSetupState({
  ga4Missing,
  crawlAvailable,
}: Readonly<{
  ga4Missing: boolean;
  crawlAvailable: boolean;
}>) {
  const [open, setOpen] = useState(false);
  const canManage = useWorkspaceCapability('manage_credentials');
  const startConnect = useStartConnect();
  const connectCrawl = crawlAvailable ? (
    <ActionButton action="connectCrawlLogs" onClick={() => setOpen(true)} disabled={!canManage} />
  ) : null;
  return (
    <>
      {ga4Missing ? (
        <StateBlock
          kind="empty"
          icon={Unplug}
          heading="Connect a traffic source"
          action={
            <>
              {canManage && startConnect ? (
                <Button onClick={() => startConnect('ga4')}>
                  <Icon icon={Plug} />
                  Connect Google Analytics 4
                </Button>
              ) : null}
              {crawlAvailable ? (
                <Button variant="quiet" onClick={() => setOpen(true)} disabled={!canManage}>
                  <Icon icon={ACTIONS.connectCrawlLogs.icon} />
                  {ACTIONS.connectCrawlLogs.label}
                </Button>
              ) : null}
            </>
          }
        />
      ) : (
        <StateBlock
          kind="empty"
          icon={Unplug}
          heading="Connect crawl logs"
          action={connectCrawl ?? undefined}
        />
      )}
      {crawlAvailable ? (
        <CrawlLogConnections open={open} onOpenChange={setOpen} headerWhenEmpty={false} />
      ) : null}
    </>
  );
}
