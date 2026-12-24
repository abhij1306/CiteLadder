import type { ReactNode } from 'react';

import { ConnectBigCommerce } from '@/components/settings/bigcommerce-rows';
import { CONNECT_ADMIN_ONLY } from '@/components/settings/connect-provider-button';
import { FAMILY_META, type GrantFamily } from '@/components/settings/grant-model';
import {
  AVAILABLE_COLUMNS,
  ConnectButton,
  FAMILY_ICON,
  NameCell,
} from '@/components/settings/integration-row-parts';
import { DataTable } from '@/components/ui/data-table';
import { Icon } from '@/components/ui/icon';
import { TableActionsCell, TableRow } from '@/components/ui/table';
import { Text } from '@/components/ui/typography';
import { SettingsGroup } from '@/components/ui/setting-row';
import { integrationsApi } from '@/lib/api/integrations';
import { ICONS, ShoppingBag } from '@/lib/icons';
import { hardNavigate } from '@/lib/navigation/hard-navigate';
import { useWorkspaceCapability } from '@/lib/project/project-context';

function AvailableRow({
  id,
  icon,
  title,
  action,
}: Readonly<{ id: string; icon: ReactNode; title: string; action: ReactNode }>) {
  const canManage = useWorkspaceCapability('manage_credentials');
  return (
    <TableRow data-testid={`available-row-${id}`}>
      <NameCell icon={icon} name={title} />
      <TableActionsCell>{canManage ? action : null}</TableActionsCell>
    </TableRow>
  );
}

export function AvailableIntegrations({
  workspaceId,
  families,
  onConnectCrawlLogs,
}: Readonly<{
  workspaceId: string;
  families: readonly GrantFamily[];
  onConnectCrawlLogs: (() => void) | null;
}>) {
  const canManage = useWorkspaceCapability('manage_credentials');
  return (
    <SettingsGroup title="Available" region={false}>
      <DataTable label="Available" columns={AVAILABLE_COLUMNS}>
        {families.map((family) => {
          const { title, product, connectProvider } = FAMILY_META[family];
          return (
            <AvailableRow
              key={family}
              id={family}
              icon={FAMILY_ICON[family]}
              title={product}
              action={
                <ConnectButton
                  name={title}
                  onConnect={() =>
                    hardNavigate(integrationsApi.oauthStartUrl(connectProvider, workspaceId))
                  }
                />
              }
            />
          );
        })}
        <AvailableRow
          id="bigcommerce"
          icon={<Icon icon={ShoppingBag} tone="ink-2" />}
          title="BigCommerce"
          action={<ConnectBigCommerce workspaceId={workspaceId} />}
        />
        {onConnectCrawlLogs ? (
          <AvailableRow
            id="crawl-logs"
            icon={<Icon icon={ICONS.aiTraffic} tone="ink-2" />}
            title="Crawl logs"
            action={<ConnectButton name="crawl logs" onConnect={onConnectCrawlLogs} />}
          />
        ) : null}
      </DataTable>
      {canManage ? null : <Text variant="description">{CONNECT_ADMIN_ONLY}</Text>}
    </SettingsGroup>
  );
}
