import { useMutation, useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';

import type { AgentConnector } from '@citeladder/contracts/agent-connectors';
import { CONNECT_ADMIN_ONLY } from '@/components/settings/connect-provider-button';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/dialog';
import { DisplayTime } from '@/components/ui/display-time';
import { Icon } from '@/components/ui/icon';
import { ItemRow } from '@/components/ui/list-row';
import { Notice, readErrorProps } from '@/components/ui/notice';
import { SectionBleed } from '@/components/ui/section';
import { SettingsGroup } from '@/components/ui/setting-row';
import { StateBlock } from '@/components/ui/state-block';
import { StatusMark, type StatusTone } from '@/components/ui/status-mark';
import {
  agentConnectorMutations,
  agentConnectorQueries,
  agentConnectorsApi,
} from '@/lib/api/agent-connectors';
import { Check, Plug } from '@/lib/icons';
import { hardNavigate } from '@/lib/navigation/hard-navigate';
import { useUrlParam } from '@/lib/navigation/url-params';
import { useActiveWorkspaceId, useWorkspaceCapability } from '@/lib/project/project-context';

type Connection = AgentConnector['connection'];
type RowState = 'off' | Connection['status'];

const STATE: Record<RowState, { label: string; tone: StatusTone }> = {
  off: { label: 'Off', tone: 'neutral' },
  not_connected: { label: 'Not connected', tone: 'neutral' },
  connected: { label: 'Connected', tone: 'positive' },
  needs_reauth: { label: 'Reconnect needed', tone: 'warning' },
};

const SIGN_IN_ERRORS: Record<string, string> = {
  connector_state_invalid:
    'The connect link expired or was opened in a different browser. Start again from here.',
  connector_not_enabled: 'A workspace owner or admin must turn this connector on first.',
  connector_unavailable: 'The service did not answer. Try again in a few minutes.',
};

function signInError(code: string) {
  return Object.hasOwn(SIGN_IN_ERRORS, code)
    ? SIGN_IN_ERRORS[code]
    : 'The connection could not be completed. Try again.';
}

function rowState(connector: AgentConnector): RowState {
  return connector.enabled ? connector.connection.status : 'off';
}

function count(tools: number | null, kind: string) {
  if (tools === null) return '';
  return ` · ${tools} ${kind} ${tools === 1 ? 'tool' : 'tools'}`;
}

function Caption({ connector }: Readonly<{ connector: AgentConnector }>) {
  const { connection } = connector;
  if (connection.status === 'not_connected') return null;
  return (
    <span>
      Connected <DisplayTime value={connection.connected_at} dateOnly />
      {count(connection.read_tools, 'read')}
      {count(connection.write_tools, 'write')}
    </span>
  );
}

type Allowed = Readonly<{ connector: AgentConnector; name: string; title: string }>;

function allowedTools(connectors: readonly AgentConnector[]): Allowed[] {
  return connectors.flatMap((connector) =>
    connector.connection.status === 'not_connected'
      ? []
      : connector.connection.allowed_tools.map((tool) => ({ connector, ...tool })),
  );
}

function AllowedRow({ workspaceId, tool }: Readonly<{ workspaceId: string; tool: Allowed }>) {
  const revoke = useMutation(agentConnectorMutations.revokeAllow(workspaceId));
  return (
    <ItemRow
      icon={<Icon icon={Check} tone="ink-2" />}
      title={tool.title}
      caption={tool.connector.name}
      status={
        revoke.isError ? <StatusMark tone="negative">Couldn&rsquo;t revoke</StatusMark> : null
      }
      actions={
        <Button
          variant="quiet"
          pending={revoke.isPending}
          pendingLabel="Revoking…"
          onClick={() => revoke.mutate({ connectorId: tool.connector.id, tool: tool.name })}
        >
          Revoke
        </Button>
      }
    />
  );
}

function AlwaysAllowed({
  workspaceId,
  connectors,
}: Readonly<{ workspaceId: string; connectors: readonly AgentConnector[] }>) {
  const tools = allowedTools(connectors);
  if (tools.length === 0) return null;
  return (
    <SettingsGroup title="Always allowed">
      <SectionBleed as="ul" rows>
        {tools.map((tool) => (
          <AllowedRow
            key={`${tool.connector.id}/${tool.name}`}
            workspaceId={workspaceId}
            tool={tool}
          />
        ))}
      </SectionBleed>
    </SettingsGroup>
  );
}

function Disconnect({
  workspaceId,
  connector,
}: Readonly<{ workspaceId: string; connector: AgentConnector }>) {
  const [open, setOpen] = useState(false);
  const disconnect = useMutation(agentConnectorMutations.disconnect(workspaceId));
  const close = () => {
    disconnect.reset();
    setOpen(false);
  };
  return (
    <>
      <Button variant="quiet" onClick={() => setOpen(true)}>
        Disconnect
      </Button>
      <ConfirmDialog
        request={
          open
            ? {
                question: `Disconnect ${connector.name}`,
                body: `The Agent stops using ${connector.name} in your chats, and its always-allowed tools are revoked.`,
                confirmLabel: 'Disconnect',
                destructive: true,
                onConfirm: () => disconnect.mutate(connector.id, { onSuccess: close }),
              }
            : null
        }
        pending={disconnect.isPending}
        onCancel={close}
      >
        <Notice kind="mutation" error={disconnect.error} act="disconnect the connector" />
      </ConfirmDialog>
    </>
  );
}

type Toggle = ReturnType<typeof useToggle>;

function useToggle(workspaceId: string) {
  const enable = useMutation(agentConnectorMutations.enable(workspaceId));
  const disable = useMutation(agentConnectorMutations.disable(workspaceId));
  return { enable, disable, failed: enable.isError || disable.isError };
}

function Actions({
  workspaceId,
  connector,
  toggle: { enable, disable },
}: Readonly<{ workspaceId: string; connector: AgentConnector; toggle: Toggle }>) {
  const canManage = useWorkspaceCapability('manage_credentials');
  const canRun = useWorkspaceCapability('run');
  const state = rowState(connector);
  const connect = () => hardNavigate(agentConnectorsApi.connectUrl(workspaceId, connector.id));
  return (
    <>
      {canRun && state === 'not_connected' ? (
        <Button variant="secondary" onClick={connect}>
          Connect
        </Button>
      ) : null}
      {canRun && state === 'needs_reauth' ? (
        <Button variant="secondary" onClick={connect}>
          Reconnect
        </Button>
      ) : null}
      {canRun && connector.connection.status !== 'not_connected' ? (
        <Disconnect workspaceId={workspaceId} connector={connector} />
      ) : null}
      {canManage && state === 'off' ? (
        <Button
          variant="secondary"
          pending={enable.isPending}
          pendingLabel="Turning on…"
          onClick={() => enable.mutate(connector.id)}
        >
          Turn on
        </Button>
      ) : null}
      {canManage && state !== 'off' ? (
        <Button
          variant="quiet"
          pending={disable.isPending}
          pendingLabel="Turning off…"
          onClick={() => disable.mutate(connector.id)}
        >
          Turn off
        </Button>
      ) : null}
    </>
  );
}

function ConnectorRow({
  workspaceId,
  connector,
}: Readonly<{ workspaceId: string; connector: AgentConnector }>) {
  const canManage = useWorkspaceCapability('manage_credentials');
  const toggle = useToggle(workspaceId);
  const state = rowState(connector);
  const status = toggle.failed ? (
    <StatusMark tone="negative">Couldn&rsquo;t update</StatusMark>
  ) : (
    <StatusMark tone={STATE[state].tone}>{STATE[state].label}</StatusMark>
  );
  const caption =
    state === 'off' && !canManage ? CONNECT_ADMIN_ONLY : <Caption connector={connector} />;
  return (
    <ItemRow
      data-testid={`connector-row-${connector.id}`}
      icon={<Icon icon={Plug} tone="ink-2" />}
      title={connector.name}
      caption={caption}
      status={status}
      actions={<Actions workspaceId={workspaceId} connector={connector} toggle={toggle} />}
    />
  );
}

function CallbackNotice({
  notice,
}: Readonly<{ notice: { connected: string | null; error: string | null; name: string | null } }>) {
  if (notice.connected)
    return (
      <Notice tone="positive">
        <strong>{notice.name ?? 'Connector'} connected.</strong>
      </Notice>
    );
  if (notice.error)
    return (
      <Notice tone="negative">
        <strong>Connection failed.</strong> {signInError(notice.error)}
      </Notice>
    );
  return null;
}

export function AgentConnectors() {
  const workspaceId = useActiveWorkspaceId();
  const connected = useUrlParam('connected');
  const error = useUrlParam('error');
  const [callback] = useState(() => ({ connected, error }));
  const hasCallback = connected !== null || error !== null;
  useEffect(() => {
    if (!hasCallback) return;
    const url = new URL(window.location.href);
    for (const key of ['connected', 'error', 'connector']) url.searchParams.delete(key);
    window.history.replaceState(null, '', url);
  }, [hasCallback]);
  const query = useQuery({
    ...agentConnectorQueries.list(workspaceId),
    enabled: workspaceId !== null,
  });
  const connectors = query.data ?? [];
  const name = connectors.find((connector) => connector.id === callback.connected)?.name ?? null;
  return (
    <>
      <CallbackNotice notice={{ ...callback, name }} />
      <SettingsGroup title="Agent connectors">
        {query.isError ? (
          <StateBlock
            kind="error"
            title="Couldn't load connectors"
            {...readErrorProps(query)}
            fallback="Couldn't load connectors. The request failed or timed out."
          />
        ) : null}
        {workspaceId === null || query.isLoading ? (
          <StateBlock kind="loading" label="Loading connectors…" shape={{ kind: 'list' }} />
        ) : null}
        {workspaceId !== null && query.isSuccess ? (
          <SectionBleed as="ul" rows>
            {connectors.map((connector) => (
              <ConnectorRow key={connector.id} workspaceId={workspaceId} connector={connector} />
            ))}
          </SectionBleed>
        ) : null}
      </SettingsGroup>
      {workspaceId !== null && query.isSuccess ? (
        <AlwaysAllowed workspaceId={workspaceId} connectors={connectors} />
      ) : null}
    </>
  );
}
