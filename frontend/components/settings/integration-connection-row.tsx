import { useMutation } from '@tanstack/react-query';
import { useState, type ReactNode } from 'react';

import { BackfillHistory } from '@/components/settings/backfill-progress';
import {
  FAMILY_META,
  isGrantGone,
  joinProviderLabels,
  PROVIDER_META,
  type GrantModel,
} from '@/components/settings/grant-model';
import { ChoosePropertyButton, ReconnectButton } from '@/components/integrations/source-buttons';
import {
  FAMILY_ICON,
  GrantState,
  NameCell,
  StatusCell,
  SyncedCell,
} from '@/components/settings/integration-row-parts';
import { MoreHorizontal, Pencil, Plug, PlugZap, RefreshCw, Trash2, Unplug } from '@/lib/icons';
import { useProjectContext, useWorkspaceCapability } from '@/lib/project/project-context';
import {
  SelectedPropertyMark,
  useActiveMapping,
  usePropertyPicker,
} from '@/components/settings/property-picker';
import { useFollowedSync } from '@/components/settings/use-followed-sync';
import { Joined } from '@/components/ui/joined';
import { StatusMark } from '@/components/ui/status-mark';
import { IconButton } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/dialog';
import { Notice } from '@/components/ui/notice';
import { hardNavigate } from '@/lib/navigation/hard-navigate';
import {
  integrationsApi,
  integrationsMutations,
  type AnalyticsConnection,
  type IntegrationPropertyMapping,
} from '@/lib/api/integrations';
import { humanizeApiError } from '@/lib/api/errors';
import { formatCount, formatShortDate, pluralCount } from '@/lib/format';
import { DisplayTime } from '@/components/ui/display-time';
import { SYNC_RUN_STATES } from '@/lib/integrations/status';
import { ClampText } from '@/components/ui/clamp-text';
import { Icon } from '@/components/ui/icon';
import { Inline } from '@/components/ui/layout';
import { TableActionsCell, TableRow } from '@/components/ui/table';
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuLabel,
  MenuSeparator,
  MenuTrigger,
} from '@/components/ui/menu';

type ConnectionMutation = {
  isPending: boolean;
  error: unknown;
  mutate: () => void;
};
type SyncRun = Awaited<ReturnType<typeof integrationsApi.getSync>>;

const connectionAction = (
  mutation: Omit<ConnectionMutation, 'mutate'>,
  run: () => void,
): ConnectionMutation => ({
  isPending: mutation.isPending,
  error: mutation.error,
  mutate: run,
});

function waitingLabel(status: SyncRun['status']): string {
  if (status === 'leased') return 'assigned to a worker';
  if (status === 'retry_wait') return 'awaiting retry';
  return 'waiting for a worker';
}

const TEST_FAILURE: Record<string, string> = {
  grant_auth_failed: 'The provider refused this grant. Reconnect to renew consent.',
  token_refresh_failed: 'The provider did not renew access. Try again, or reconnect.',
  property_not_accessible: 'This account can no longer read the selected property.',
  rate_limited: 'The provider is rate limiting requests. Try again in a few minutes.',
  provider_rate_limited: 'The store is rate limiting requests. Try again in a few minutes.',
  store_not_found: 'No open store answers to this store hash. Check it in BigCommerce.',
};

function DisconnectGrant({
  grant,
  open,
  onClose,
}: Readonly<{ grant: GrantModel; open: boolean; onClose: () => void }>) {
  const title = FAMILY_META[grant.family].title;
  const [connection] = grant.connections;
  const disconnect = useMutation(integrationsMutations.disconnect(connection.workspace_id));
  const sources = joinProviderLabels(grant.connections.map((item) => item.provider));
  return (
    <ConfirmDialog
      request={
        open
          ? {
              question: `Disconnect ${title}`,
              body: `CiteLadder's access to ${sources} is revoked and their properties stop importing.`,
              confirmLabel: 'Disconnect',
              destructive: true,
              onConfirm: () => disconnect.mutate(connection.id, { onSuccess: onClose }),
            }
          : null
      }
      pending={disconnect.isPending}
      onCancel={onClose}
    >
      <Notice kind="mutation" error={disconnect.error} act="disconnect the integration" />
    </ConfirmDialog>
  );
}

function RowFacts({
  connection,
  property,
}: Readonly<{ connection: AnalyticsConnection; property: string }>) {
  return (
    <>
      {property ? (
        <MenuLabel>
          <ClampText text="caption-mono">{property}</ClampText>
        </MenuLabel>
      ) : null}
      <MenuLabel>
        <Inline as="span" gap="tight">
          <span className="shrink-0">History</span>
          <BackfillHistory workspaceId={connection.workspace_id} connectionId={connection.id} />
        </Inline>
      </MenuLabel>
    </>
  );
}

type Shown = 'reconnect' | 'choose' | null;

function shownAction({
  canManage,
  grant,
  chooseAllowed,
  property,
}: Readonly<{
  canManage: boolean;
  grant: GrantModel;
  chooseAllowed: boolean;
  property: string;
}>): Shown {
  if (canManage && (grant.status === 'needs_reauth' || grant.status === 'error'))
    return 'reconnect';
  return chooseAllowed && !property ? 'choose' : null;
}

type MenuActs = Readonly<{
  canManage: boolean;
  canRun: boolean;
  shown: Shown;
  chooseAllowed: boolean;
  choosePending: boolean;
  syncDisabled: boolean;
  onChoose: () => void;
  onSync: () => void;
  onTest: () => void;
  onReconnect: () => void;
}>;

function WorkItems(acts: MenuActs) {
  return (
    <>
      {acts.chooseAllowed && acts.shown !== 'choose' ? (
        <MenuItem
          icon={<Icon icon={Pencil} />}
          disabled={acts.choosePending}
          onSelect={acts.onChoose}
        >
          Choose property
        </MenuItem>
      ) : null}
      {acts.canRun ? (
        <MenuItem
          icon={<Icon icon={RefreshCw} />}
          disabled={acts.syncDisabled}
          onSelect={acts.onSync}
        >
          Sync now
        </MenuItem>
      ) : null}
      {acts.canManage ? (
        <MenuItem icon={<Icon icon={PlugZap} />} onSelect={acts.onTest}>
          Test
        </MenuItem>
      ) : null}
      {acts.canManage && acts.shown !== 'reconnect' ? (
        <MenuItem icon={<Icon icon={Plug} />} onSelect={acts.onReconnect}>
          Reconnect
        </MenuItem>
      ) : null}
    </>
  );
}

function DestructiveItems({
  property,
  family,
  gone,
  onRemove,
  onDisconnect,
}: Readonly<{
  property: string;
  family: string;
  gone: boolean;
  onRemove: () => void;
  onDisconnect: () => void;
}>) {
  if (!property && gone) return null;
  return (
    <>
      <MenuSeparator />
      {property ? (
        <MenuItem icon={<Icon icon={Trash2} />} danger onSelect={onRemove}>
          Remove
        </MenuItem>
      ) : null}
      {gone ? null : (
        <MenuItem icon={<Icon icon={Unplug} />} danger onSelect={onDisconnect}>
          Disconnect {family}
        </MenuItem>
      )}
    </>
  );
}

function ConnectionActions({
  connection,
  grant,
  label,
  property,
  busy,
  syncDisabled,
  onTest,
  onSync,
  onRemove,
}: Readonly<{
  connection: AnalyticsConnection;
  grant: GrantModel;
  label: string;
  property: string;
  busy: boolean;
  syncDisabled: boolean;
  onTest: () => void;
  onSync: () => void;
  onRemove: () => void;
}>) {
  const canManage = useWorkspaceCapability('manage_credentials');
  const canRun = useWorkspaceCapability('run');
  const picker = usePropertyPicker(connection);
  const [disconnecting, setDisconnecting] = useState(false);
  const family = FAMILY_META[grant.family];
  const reconnect = () =>
    hardNavigate(integrationsApi.oauthStartUrl(family.connectProvider, connection.workspace_id));
  const shown = shownAction({
    canManage,
    grant,
    chooseAllowed: picker.allowed,
    property,
  });

  return (
    <>
      {shown === 'reconnect' ? (
        <ReconnectButton provider={connection.provider} onReconnect={reconnect} />
      ) : null}
      {shown === 'choose' ? (
        <ChoosePropertyButton picker={picker} disabled={busy || picker.pending} />
      ) : null}
      <Menu>
        <MenuTrigger asChild>
          <IconButton icon={MoreHorizontal} label={`${label} actions`} disabled={busy} />
        </MenuTrigger>
        <MenuContent align="end">
          <RowFacts connection={connection} property={property} />
          <MenuSeparator />
          <WorkItems
            canManage={canManage}
            canRun={canRun}
            shown={shown}
            chooseAllowed={picker.allowed}
            choosePending={picker.pending}
            syncDisabled={syncDisabled}
            onChoose={picker.open}
            onSync={onSync}
            onTest={onTest}
            onReconnect={reconnect}
          />
          {canManage ? (
            <DestructiveItems
              property={property}
              family={family.title}
              gone={isGrantGone(grant.status)}
              onRemove={onRemove}
              onDisconnect={() => setDisconnecting(true)}
            />
          ) : null}
        </MenuContent>
      </Menu>
      {picker.dialog}
      {canManage ? (
        <DisconnectGrant
          grant={grant}
          open={disconnecting}
          onClose={() => setDisconnecting(false)}
        />
      ) : null}
    </>
  );
}

function MarkLine({ mark, text }: Readonly<{ mark: ReactNode; text: ReactNode }>) {
  return (
    <>
      {mark}
      <ClampText>{text}</ClampText>
    </>
  );
}

function RunSummary({ run, runActive }: Readonly<{ run: SyncRun; runActive: boolean }>) {
  const rows = `${formatCount(run.row_count)} rows`;
  const window = `window ${formatShortDate(run.window_start)}–${formatShortDate(run.window_end)}`;
  const mark = (
    <StatusMark variant="run-status" value={SYNC_RUN_STATES[run.status].badge}>
      {SYNC_RUN_STATES[run.status].label}
    </StatusMark>
  );
  if (runActive)
    return (
      <MarkLine
        mark={mark}
        text={
          run.status === 'running' ? (
            `${rows} · ${window}`
          ) : (
            <Joined
              parts={[
                <span key="enqueued">
                  Enqueued <DisplayTime value={run.created_at} />
                </span>,
                waitingLabel(run.status),
              ]}
            />
          )
        }
      />
    );
  if (run.processing)
    return (
      <MarkLine
        mark={
          <StatusMark variant="run-status" value="running">
            Processing
          </StatusMark>
        }
        text={`${rows} imported · updating reports`}
      />
    );
  const result =
    run.status === 'succeeded' ? `${rows} imported · ${window}` : run.error_detail || window;
  return <MarkLine mark={mark} text={result} />;
}

function ConnectionStatus({
  connection,
  grant,
  hasProperty,
  working,
  actionError,
  testState,
  activeRun,
  runActive,
}: Readonly<{
  connection: AnalyticsConnection;
  grant: GrantModel;
  hasProperty: boolean;
  working: string | null;
  actionError: unknown;
  testState: { ok: boolean; message: string } | null;
  activeRun: SyncRun | null;
  runActive: boolean;
}>) {
  if (working)
    return (
      <StatusMark variant="run-status" value="running">
        {working}
      </StatusMark>
    );
  if (actionError) {
    return (
      <MarkLine
        mark={<StatusMark tone="negative">Failed</StatusMark>}
        text={humanizeApiError(actionError, "Couldn't update the connection. Try again.").message}
      />
    );
  }
  if (testState)
    return (
      <MarkLine
        mark={
          <StatusMark tone={testState.ok ? 'positive' : 'negative'}>
            {testState.ok ? 'Test passed' : 'Test failed'}
          </StatusMark>
        }
        text={testState.message}
      />
    );
  if (activeRun) return <RunSummary run={activeRun} runActive={runActive} />;
  if (grant.status !== 'connected' || hasProperty) return <GrantState status={grant.status} />;
  return <SelectedPropertyMark connection={connection} />;
}

function partialReasons(mapping: IntegrationPropertyMapping | null): string {
  const read = mapping?.partial_catalog?.products_read;
  const notAdded = mapping?.catalog_full?.products_not_added;
  return [
    read === undefined ? '' : `${formatCount(read)} products read, catalog limit reached`,
    notAdded === undefined
      ? ''
      : `${pluralCount(notAdded, 'product')} not added, the catalog is full`,
  ]
    .filter(Boolean)
    .join('; ');
}

function ConnectionRowView({
  connection,
  grant,
  mapping,
  testMutation,
  syncMutation,
  removeMutation,
  testState,
  activeRun,
  runActive,
  runInFlight,
  busy,
}: Readonly<{
  connection: AnalyticsConnection;
  grant: GrantModel;
  mapping: IntegrationPropertyMapping | null;
  testMutation: ConnectionMutation;
  syncMutation: ConnectionMutation;
  removeMutation: ConnectionMutation;
  testState: { ok: boolean; message: string } | null;
  activeRun: SyncRun | null;
  runActive: boolean;
  runInFlight: boolean;
  busy: boolean;
}>) {
  const { label } = PROVIDER_META[connection.provider];
  const property = mapping?.property_ref ?? '';
  const partial = partialReasons(mapping);
  const actionError = syncMutation.error ?? removeMutation.error;
  let working: string | null = null;
  if (testMutation.isPending) working = 'Testing…';
  else if (removeMutation.isPending) working = 'Removing…';
  else if (syncMutation.isPending) working = 'Syncing…';

  return (
    <TableRow data-testid={`connection-row-${connection.provider}`}>
      <NameCell
        icon={FAMILY_ICON[grant.family]}
        name={label}
        detail={mapping?.property_ref}
        note={
          partial ? <ClampText text="description">{`Partial: ${partial}`}</ClampText> : undefined
        }
      />
      <StatusCell>
        <ConnectionStatus
          connection={connection}
          grant={grant}
          hasProperty={Boolean(property)}
          working={working}
          actionError={actionError}
          testState={testState}
          activeRun={activeRun}
          runActive={runActive}
        />
      </StatusCell>
      <SyncedCell value={connection.last_synced_at} />
      <TableActionsCell>
        <ConnectionActions
          connection={connection}
          grant={grant}
          label={label}
          property={property}
          busy={busy}
          syncDisabled={busy || runInFlight || !property || grant.status !== 'connected'}
          onTest={testMutation.mutate}
          onSync={syncMutation.mutate}
          onRemove={removeMutation.mutate}
        />
      </TableActionsCell>
    </TableRow>
  );
}

export function ConnectionRow({
  connection,
  grant,
}: Readonly<{ connection: AnalyticsConnection; grant: GrantModel }>) {
  const [testState, setTestState] = useState<{ ok: boolean; message: string } | null>(null);
  const { activeProject } = useProjectContext();
  const mapping = useActiveMapping(
    connection.workspace_id,
    connection.id,
    activeProject?.id ?? null,
  );
  const followed = useFollowedSync(connection, mapping);
  const testMutation = useMutation({
    ...integrationsMutations.test(connection.workspace_id, connection.id),
    onMutate: () => {
      syncMutation.reset();
      removeMutation.reset();
    },
    onSuccess: (result) => {
      setTestState(
        result.status === 'ok'
          ? { ok: true, message: 'Connection succeeded.' }
          : {
              ok: false,
              message: `Connection failed. ${
                TEST_FAILURE[result.error_code] ??
                'The provider did not answer as expected. Try again in a few minutes.'
              }`,
            },
      );
    },
    onError: (error) =>
      setTestState({
        ok: false,
        message: humanizeApiError(error, "Couldn't test the connection. Try again.").message,
      }),
  });
  // react-doctor-disable-next-line
  const syncMutation = useMutation(
    integrationsMutations.sync(connection.workspace_id, connection.id),
  );
  const startSync = () =>
    syncMutation.mutate(activeProject ? { project_id: activeProject.id } : {}, {
      onSuccess: (enqueued) => {
        setTestState(null);
        followed.follow(enqueued.sync_run_id);
      },
    });
  const removeMutation = useMutation(integrationsMutations.deleteMapping(connection.workspace_id));
  const removeMapping = () => {
    if (mapping) removeMutation.mutate(mapping.id);
  };
  const busy = testMutation.isPending || syncMutation.isPending || removeMutation.isPending;

  return (
    <ConnectionRowView
      connection={connection}
      grant={grant}
      mapping={mapping}
      testMutation={connectionAction(testMutation, () => testMutation.mutate())}
      syncMutation={connectionAction(syncMutation, startSync)}
      removeMutation={connectionAction(removeMutation, removeMapping)}
      testState={testState}
      activeRun={followed.run}
      runActive={followed.active}
      runInFlight={followed.inFlight}
      busy={busy}
    />
  );
}
