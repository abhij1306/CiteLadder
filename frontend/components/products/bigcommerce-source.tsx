import { useMutation, useQuery } from '@tanstack/react-query';
import { useState } from 'react';

import { ConnectBigCommerce } from '@/components/settings/bigcommerce-rows';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Inline, Stack } from '@/components/ui/layout';
import { Notice } from '@/components/ui/notice';
import { Select } from '@/components/ui/select';
import { StatusMark } from '@/components/ui/status-mark';
import { Text } from '@/components/ui/typography';
import { commerceMutations, commerceQueries } from '@/lib/api/commerce';
import { integrationsQueries } from '@/lib/api/integrations';
import type { ProjectScope } from '@/lib/api/query-keys/scope';
import { RefreshCw } from '@/lib/icons';
import { Icon } from '@/components/ui/icon';
import { useWorkspaceCapability } from '@/lib/project/project-context';
import type { CatalogStoreSync } from '@citeladder/contracts/commerce-suite';

type SyncStatus = NonNullable<CatalogStoreSync['sync']>['status'];
const SYNC_LABEL: Record<SyncStatus, string> = {
  queued: 'Sync queued',
  leased: 'Syncing',
  running: 'Syncing',
  retry_wait: 'Waiting to retry',
  succeeded: 'Synced',
  failed: 'Sync failed',
  cancelled: 'Sync cancelled',
};
const ACTIVE: ReadonlySet<SyncStatus> = new Set(['queued', 'leased', 'running', 'retry_wait']);

function useBigCommerceStores(workspaceId: string, enabled: boolean) {
  const connections = useQuery({ ...integrationsQueries.connections(workspaceId), enabled });
  return {
    query: connections,
    stores: (connections.data ?? []).filter(
      (connection) =>
        connection.provider === 'bigcommerce' && connection.grant_status === 'connected',
    ),
  };
}

export function useBigCommerceChoice(
  scope: Readonly<{ workspaceId: string; projectId: string }>,
  enabled: boolean,
) {
  const stores = useBigCommerceStores(scope.workspaceId, enabled);
  const [choice, setChoice] = useState<string | null>(null);
  const [resynced, setResynced] = useState(false);
  const linked = useQuery({ ...commerceQueries.storeSync(scope), enabled: enabled || resynced });
  const linkedStore = stores.stores.find((item) => item.id === linked.data?.connection_id);
  const fallback = linked.isSuccess ? (linkedStore?.id ?? stores.stores[0]?.id) : undefined;
  return {
    stores,
    storeId: choice ?? fallback ?? null,
    choose: setChoice,
    resynced: () => setResynced(true),
  };
}

function StoreSync({
  scope,
  sync,
  onResync,
}: Readonly<{ scope: ProjectScope; sync: CatalogStoreSync; onResync: () => void }>) {
  const resync = useMutation(commerceMutations.resyncStore(scope));
  const status = sync.sync?.status ?? null;
  const last = sync.last_import;
  return (
    <Stack gap="compact">
      <Inline gap="compact" wrap>
        {status ? (
          <StatusMark tone={status === 'failed' ? 'negative' : 'neutral'}>
            {SYNC_LABEL[status]}
          </StatusMark>
        ) : null}
        {last ? (
          <Text variant="description" aria-label="Last sync results">
            {last.created} added, {last.updated} updated, {last.unchanged} unchanged,{' '}
            {last.rejected} rejected
          </Text>
        ) : null}
        <Button
          variant="secondary"
          pending={resync.isPending}
          pendingLabel="Queuing…"
          disabled={resync.isPending || (status !== null && ACTIVE.has(status))}
          onClick={() => resync.mutate(sync.connection_id, { onSuccess: onResync })}
        >
          <Icon icon={RefreshCw} />
          Re-sync
        </Button>
      </Inline>
      <Notice kind="mutation" error={resync.error} act="re-sync the store" />
    </Stack>
  );
}

export function BigCommerceSource({
  scope,
  stores,
  storeId,
  onStore,
  onResync,
}: Readonly<{
  scope: ProjectScope;
  stores: ReturnType<typeof useBigCommerceStores>;
  storeId: string | null;
  onStore: (id: string) => void;
  onResync: () => void;
}>) {
  const sync = useQuery(commerceQueries.storeSync(scope));
  const canManage = useWorkspaceCapability('manage_credentials');
  if (stores.query.isError)
    return <Notice tone="negative">Couldn&rsquo;t load connected stores.</Notice>;
  if (!stores.query.isSuccess) return null;
  if (!stores.stores.length)
    return (
      <Inline wrap>
        <Text as="p" variant="description">
          No BigCommerce store is connected.
        </Text>
        {canManage && scope.workspaceId ? (
          <ConnectBigCommerce workspaceId={scope.workspaceId} />
        ) : null}
      </Inline>
    );
  return (
    <Stack gap="compact">
      <Field label="Store">
        {(props) => (
          <Select
            {...props}
            value={storeId ?? undefined}
            onValueChange={onStore}
            options={stores.stores.map((store) => ({
              value: store.id,
              label: `${store.label} (${store.account_ref})`,
            }))}
          />
        )}
      </Field>
      {sync.isError ? <Notice tone="negative">Couldn&rsquo;t load the last sync.</Notice> : null}
      {sync.data?.connection_id === storeId ? (
        <StoreSync scope={scope} sync={sync.data} onResync={onResync} />
      ) : null}
    </Stack>
  );
}
