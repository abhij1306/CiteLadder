import { isUnread, StaleNotice } from '@/components/ui/retained-read';
import { useQuery } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';

import { useOAuthReturn, type OAuthReturn } from '@/lib/integrations/use-oauth-return';
import { CrawlLogConnections } from '@/components/ai-traffic/crawl-log-connections';
import { useCrawlSources } from '@/lib/ai-traffic/use-crawl-connections';
import {
  FAMILY_META,
  GRANT_FAMILY,
  isIntegrationProvider,
  type GrantFamily,
  type GrantModel,
} from '@/components/settings/grant-model';
import { StoreRow } from '@/components/settings/bigcommerce-rows';
import { AvailableIntegrations } from '@/components/settings/integration-available';
import { ConnectionRow } from '@/components/settings/integration-connection-row';
import { CONNECTED_COLUMNS } from '@/components/settings/integration-row-parts';
import { DataTable } from '@/components/ui/data-table';
import {
  integrationsQueries,
  refreshIntegrations,
  isAnalyticsConnection,
  type AnalyticsConnection,
  type IntegrationConnection,
} from '@/lib/api/integrations';
import { oauthErrorMessage } from '@/components/integrations/data-sources';
import {
  useActiveWorkspaceId,
  useProjectContext,
  useWorkspaceCapability,
} from '@/lib/project/project-context';
import { Notice, readErrorProps } from '@/components/ui/notice';
import { SettingsGroup } from '@/components/ui/setting-row';
import { StateBlock } from '@/components/ui/state-block';

const PROVIDER_ORDER: Record<AnalyticsConnection['provider'], number> = {
  gsc: 0,
  ga4: 1,
  bing: 2,
  merchant_center: 3,
};

const FAMILY_ORDER: GrantFamily[] = ['google', 'microsoft'];

function groupIntoGrants(connections: AnalyticsConnection[]): GrantModel[] {
  const byGrant = new Map<string, GrantModel['connections']>();
  for (const connection of connections) {
    const group = byGrant.get(connection.grant_id);
    if (group) group.push(connection);
    else byGrant.set(connection.grant_id, [connection]);
  }
  const grants: GrantModel[] = [];
  for (const grouped of byGrant.values()) {
    const sorted = grouped.sort((a, b) => PROVIDER_ORDER[a.provider] - PROVIDER_ORDER[b.provider]);
    const [first] = sorted;
    grants.push({
      family: GRANT_FAMILY[first.provider],
      status: first.grant_status,
      connections: sorted,
    });
  }
  return grants.sort((a, b) => FAMILY_ORDER.indexOf(a.family) - FAMILY_ORDER.indexOf(b.family));
}

function CallbackNotice({ notice }: Readonly<{ notice: OAuthReturn }>) {
  if (notice.connected) {
    const family = isIntegrationProvider(notice.connected) ? GRANT_FAMILY[notice.connected] : null;
    return (
      <Notice tone="positive">
        <strong>{family ? FAMILY_META[family].title : 'Integration'} connected.</strong> Nothing
        imports until you choose a property.
      </Notice>
    );
  }
  if (notice.error) {
    return (
      <Notice tone="negative">
        <strong>Connection failed.</strong> {oauthErrorMessage(notice.error)}
      </Notice>
    );
  }
  return null;
}

function useCrawlLogState() {
  const { activeProject } = useProjectContext();
  const sources = useCrawlSources(activeProject?.id ?? '', activeProject?.workspace_id ?? '');
  const [open, setOpen] = useState(false);
  return {
    open,
    setOpen,
    live: sources.data?.items.filter((source) => source.status === 'active').length ?? 0,
    offer: Boolean(activeProject) && sources.data?.availability === 'available',
  };
}

function Connected({
  grants,
  stores,
  crawlSources,
  crawlRows,
  extras,
}: Readonly<{
  grants: readonly GrantModel[];
  stores: readonly IntegrationConnection[];
  crawlSources: number;
  crawlRows: ReactNode;
  extras: ReactNode;
}>) {
  const canManage = useWorkspaceCapability('manage_credentials');
  const rows = grants.flatMap((grant) =>
    grant.connections.map((connection) => (
      <ConnectionRow key={connection.id} connection={connection} grant={grant} />
    )),
  );
  const own = rows.length + stores.length;
  if (own + crawlSources === 0) return extras;
  return (
    <SettingsGroup title="Connected" region={false} count={own + crawlSources}>
      <DataTable label="Connected" columns={CONNECTED_COLUMNS}>
        {rows}
        {stores.map((store) => (
          <StoreRow key={store.id} connection={store} canManage={canManage} />
        ))}
        {crawlRows}
      </DataTable>
      {extras}
    </SettingsGroup>
  );
}

export function IntegrationSettings() {
  const workspaceId = useActiveWorkspaceId();
  const notice = useOAuthReturn(refreshIntegrations);
  const crawl = useCrawlLogState();

  const connectionsQuery = useQuery({
    ...integrationsQueries.connections(workspaceId),
    enabled: workspaceId !== null,
  });

  const all = connectionsQuery.data ?? [];
  const grants = groupIntoGrants(all.filter(isAnalyticsConnection));
  const familyGrants = FAMILY_ORDER.flatMap((family) => {
    const grant = grants.find((item) => item.family === family);
    return grant && grant.status !== 'revoked' ? [grant] : [];
  });
  const available = FAMILY_ORDER.filter(
    (family) => !familyGrants.some((grant) => grant.family === family),
  );

  if (!workspaceId)
    return <StateBlock kind="loading" label="Loading your workspace…" shape={{ kind: 'list' }} />;

  const settled = !connectionsQuery.isLoading && !isUnread(connectionsQuery);
  return (
    <>
      <CallbackNotice notice={notice} />
      <StaleNotice read={connectionsQuery} subject="integrations" />
      {isUnread(connectionsQuery) ? (
        <StateBlock
          kind="error"
          title="Couldn't load integrations"
          {...readErrorProps(connectionsQuery)}
          fallback="Couldn't load integrations. The request failed or timed out."
        />
      ) : null}
      {connectionsQuery.isLoading ? (
        <StateBlock kind="loading" label="Loading integrations…" shape={{ kind: 'list' }} />
      ) : null}
      {settled ? (
        <CrawlLogConnections
          open={crawl.open}
          onOpenChange={crawl.setOpen}
          renderTable={({ rows, extras }) => (
            <Connected
              grants={familyGrants}
              stores={all.filter(
                (connection) =>
                  !isAnalyticsConnection(connection) && connection.grant_status !== 'revoked',
              )}
              crawlSources={crawl.live}
              crawlRows={rows}
              extras={extras}
            />
          )}
        />
      ) : null}
      {settled ? (
        <AvailableIntegrations
          workspaceId={workspaceId}
          families={available}
          onConnectCrawlLogs={crawl.offer ? () => crawl.setOpen(true) : null}
        />
      ) : null}
    </>
  );
}
