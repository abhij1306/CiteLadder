import { useMutation } from '@tanstack/react-query';
import { useState } from 'react';

import { CONNECT_ADMIN_ONLY } from '@/components/settings/connect-provider-button';
import { isGrantGone } from '@/components/settings/grant-model';
import { GRANT_STATUS_LABEL, GRANT_STATUS_TONE } from '@/components/settings/integration-card-view';
import { Button } from '@/components/ui/button';
import { ConfirmDialog, Dialog } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Inline, Stack } from '@/components/ui/layout';
import { ItemRow } from '@/components/ui/list-row';
import { Notice } from '@/components/ui/notice';
import { SectionBleed } from '@/components/ui/section';
import { SettingRow, SettingRows, SettingsGroup } from '@/components/ui/setting-row';
import { StatusMark } from '@/components/ui/status-mark';
import { integrationsMutations, type IntegrationConnection } from '@/lib/api/integrations';
import { Plug, ShoppingBag } from '@/lib/icons';
import { useWorkspaceCapability } from '@/lib/project/project-context';

function ConnectStore({ workspaceId }: Readonly<{ workspaceId: string }>) {
  const [open, setOpen] = useState(false);
  const [storeHash, setStoreHash] = useState('');
  const [token, setToken] = useState('');
  const connect = useMutation(integrationsMutations.connectBigCommerce(workspaceId));
  const close = () => {
    setOpen(false);
    setStoreHash('');
    setToken('');
    connect.reset();
  };
  const ready = storeHash.trim().length > 0 && token.trim().length > 0;
  return (
    <>
      <Button variant="secondary" onClick={() => setOpen(true)}>
        <Icon icon={Plug} />
        Connect BigCommerce
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next && !connect.isPending) close();
        }}
        title="Connect a BigCommerce store"
        footer={
          <>
            <Button variant="quiet" disabled={connect.isPending} onClick={close}>
              Cancel
            </Button>
            <Button
              variant="primary"
              pending={connect.isPending}
              pendingLabel="Checking…"
              disabled={!ready || connect.isPending}
              onClick={() =>
                connect.mutate(
                  { store_hash: storeHash.trim(), access_token: token.trim() },
                  { onSuccess: close },
                )
              }
            >
              Connect
            </Button>
          </>
        }
      >
        <Stack gap="compact">
          <Field label="Store hash" hint="From the API path: stores/{hash}/v3">
            {(props) => (
              <Input
                {...props}
                value={storeHash}
                autoComplete="off"
                onChange={(event) => setStoreHash(event.target.value)}
              />
            )}
          </Field>
          <Field label="Access token" hint="Store API account with Products read-only">
            {(props) => (
              <Input
                {...props}
                type="password"
                value={token}
                autoComplete="off"
                onChange={(event) => setToken(event.target.value)}
              />
            )}
          </Field>
          <Notice kind="mutation" error={connect.error} act="connect the store" />
        </Stack>
      </Dialog>
    </>
  );
}

function StoreRow({
  connection,
  canManage,
}: Readonly<{ connection: IntegrationConnection; canManage: boolean }>) {
  const [confirming, setConfirming] = useState(false);
  const test = useMutation(integrationsMutations.test(connection.workspace_id, connection.id));
  const disconnect = useMutation(integrationsMutations.disconnect(connection.workspace_id));
  const gone = isGrantGone(connection.grant_status);
  let status = (
    <StatusMark tone={GRANT_STATUS_TONE[connection.grant_status]}>
      {GRANT_STATUS_LABEL[connection.grant_status]}
    </StatusMark>
  );
  if (test.isError) status = <StatusMark tone="negative">Test failed</StatusMark>;
  if (test.data && connection.grant_status === 'connected')
    status =
      test.data.status === 'ok' ? (
        <StatusMark tone="positive">Connection succeeded</StatusMark>
      ) : (
        <StatusMark tone="negative">{test.data.detail || 'Connection failed'}</StatusMark>
      );
  return (
    <ItemRow
      data-testid="connection-row-bigcommerce"
      icon={<Icon icon={ShoppingBag} tone="ink-2" />}
      title={connection.label}
      caption={connection.account_ref}
      status={status}
      actions={
        canManage && !gone ? (
          <Inline gap="compact">
            <Button
              variant="quiet"
              pending={test.isPending}
              pendingLabel="Testing…"
              onClick={() => test.mutate()}
            >
              Test
            </Button>
            <Button variant="danger" onClick={() => setConfirming(true)}>
              Disconnect
            </Button>
            <ConfirmDialog
              request={
                confirming
                  ? {
                      question: `Disconnect ${connection.label}`,
                      body: 'CiteLadder deletes the stored token and stops syncing this store.',
                      confirmLabel: 'Disconnect',
                      destructive: true,
                      onConfirm: () =>
                        disconnect.mutate(connection.id, { onSuccess: () => setConfirming(false) }),
                    }
                  : null
              }
              pending={disconnect.isPending}
              onCancel={() => setConfirming(false)}
            >
              <Notice kind="mutation" error={disconnect.error} act="disconnect the store" />
            </ConfirmDialog>
          </Inline>
        ) : null
      }
    />
  );
}

export function BigCommerceCard({
  workspaceId,
  stores,
}: Readonly<{ workspaceId: string; stores: readonly IntegrationConnection[] }>) {
  const canManage = useWorkspaceCapability('manage_credentials');
  const connected = stores.some((store) => store.grant_status === 'connected');
  const attention = stores.find(
    (store) => store.grant_status !== 'connected' && !isGrantGone(store.grant_status),
  );
  let summary = <StatusMark tone="neutral">Not connected</StatusMark>;
  if (attention)
    summary = (
      <StatusMark tone={GRANT_STATUS_TONE[attention.grant_status]}>
        {GRANT_STATUS_LABEL[attention.grant_status]}
      </StatusMark>
    );
  else if (connected) summary = <StatusMark tone="positive">Connected</StatusMark>;
  return (
    <div data-testid="grant-card-bigcommerce">
      <SettingsGroup
        title="BigCommerce"
        status={summary}
        action={canManage ? <ConnectStore workspaceId={workspaceId} /> : null}
      >
        {canManage ? null : (
          <SettingRows>
            <SettingRow label={CONNECT_ADMIN_ONLY} />
          </SettingRows>
        )}
        {stores.length ? (
          <SectionBleed as="ul" rows>
            {stores.map((store) => (
              <StoreRow key={store.id} connection={store} canManage={canManage} />
            ))}
          </SectionBleed>
        ) : null}
      </SettingsGroup>
    </div>
  );
}
