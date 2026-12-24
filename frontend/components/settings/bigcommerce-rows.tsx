import { useMutation } from '@tanstack/react-query';
import { useRef, useState, type ReactNode, type RefObject } from 'react';

import { isGrantGone } from '@/components/settings/grant-model';
import {
  ConnectButton,
  GrantState,
  NameCell,
  StatusCell,
  SyncedCell,
} from '@/components/settings/integration-row-parts';
import { Button, IconButton } from '@/components/ui/button';
import { ConfirmDialog, Dialog } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { Icon } from '@/components/ui/icon';
import { Input } from '@/components/ui/input';
import { Stack } from '@/components/ui/layout';
import { Notice } from '@/components/ui/notice';
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from '@/components/ui/menu';
import { StatusMark } from '@/components/ui/status-mark';
import { TableActionsCell, TableRow } from '@/components/ui/table';
import { integrationsMutations, type IntegrationConnection } from '@/lib/api/integrations';
import { MoreHorizontal, PlugZap, ShoppingBag, Unplug } from '@/lib/icons';

export function ConnectBigCommerce({
  workspaceId,
  store,
  onConnected,
  returnFocusRef,
}: Readonly<{
  workspaceId: string;
  store?: IntegrationConnection;
  onConnected?: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
}>) {
  const [open, setOpen] = useState(false);
  const [storeHash, setStoreHash] = useState(store?.account_ref ?? '');
  const [token, setToken] = useState('');
  const connect = useMutation(integrationsMutations.connectBigCommerce(workspaceId));
  const close = () => {
    setOpen(false);
    setStoreHash(store?.account_ref ?? '');
    setToken('');
    connect.reset();
  };
  const ready = storeHash.trim().length > 0 && token.trim().length > 0;
  return (
    <>
      <ConnectButton
        name={store?.label ?? 'BigCommerce'}
        act={store ? 'Reconnect' : 'Connect'}
        onConnect={() => setOpen(true)}
      />
      <Dialog
        open={open}
        onOpenChange={(next) => {
          if (!next && !connect.isPending) close();
        }}
        returnFocusRef={returnFocusRef}
        title={store ? `Reconnect ${store.label}` : 'Connect a BigCommerce store'}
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
                void connect
                  .mutateAsync({ store_hash: storeHash.trim(), access_token: token.trim() })
                  .then(
                    () => {
                      onConnected?.();
                      close();
                    },
                    () => undefined,
                  )
              }
            >
              {store ? 'Reconnect' : 'Connect'}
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
                readOnly={store !== undefined}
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

function storeStatus(
  connection: IntegrationConnection,
  test: ReturnType<typeof useStoreTest>,
): ReactNode {
  if (test.isPending)
    return (
      <StatusMark variant="run-status" value="running">
        Testing…
      </StatusMark>
    );
  if (test.isError) return <StatusMark tone="negative">Test failed</StatusMark>;
  if (test.data && connection.grant_status === 'connected')
    return test.data.status === 'ok' ? (
      <StatusMark tone="positive">Connection succeeded</StatusMark>
    ) : (
      <StatusMark tone="negative">{test.data.detail || 'Connection failed'}</StatusMark>
    );
  return <GrantState status={connection.grant_status} />;
}

function useStoreTest(connection: IntegrationConnection) {
  return useMutation(integrationsMutations.test(connection.workspace_id, connection.id));
}

export function StoreRow({
  connection,
  canManage,
}: Readonly<{ connection: IntegrationConnection; canManage: boolean }>) {
  const [confirming, setConfirming] = useState(false);
  const actions = useRef<HTMLButtonElement>(null);
  const test = useStoreTest(connection);
  const disconnect = useMutation(integrationsMutations.disconnect(connection.workspace_id));
  const gone = isGrantGone(connection.grant_status);
  const refused =
    connection.grant_status === 'needs_reauth' || test.data?.error_code === 'grant_auth_failed';
  return (
    <TableRow data-testid="connection-row-bigcommerce">
      <NameCell
        icon={<Icon icon={ShoppingBag} tone="ink-2" />}
        name={connection.label}
        detail={connection.account_ref}
      />
      <StatusCell>{storeStatus(connection, test)}</StatusCell>
      <SyncedCell value={connection.last_synced_at} />
      <TableActionsCell>
        {canManage && !gone ? (
          <>
            {refused ? (
              <ConnectBigCommerce
                workspaceId={connection.workspace_id}
                store={connection}
                onConnected={test.reset}
                returnFocusRef={actions}
              />
            ) : null}
            <Menu>
              <MenuTrigger asChild>
                <IconButton
                  ref={actions}
                  icon={MoreHorizontal}
                  label={`${connection.label} actions`}
                  disabled={test.isPending}
                />
              </MenuTrigger>
              <MenuContent align="end">
                <MenuItem icon={<Icon icon={PlugZap} />} onSelect={() => test.mutate()}>
                  Test
                </MenuItem>
                <MenuSeparator />
                <MenuItem icon={<Icon icon={Unplug} />} danger onSelect={() => setConfirming(true)}>
                  Disconnect
                </MenuItem>
              </MenuContent>
            </Menu>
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
          </>
        ) : null}
      </TableActionsCell>
    </TableRow>
  );
}
