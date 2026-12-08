import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Columns, Inline, Stack } from '@/components/ui/layout';
import { Notice } from '@/components/ui/notice';
import { StatusMark } from '@/components/ui/status-mark';
import { Text } from '@/components/ui/typography';
import { providerQueries } from '@/lib/api/providers';
import type { LogicalEngine, ProviderConnection } from '@citeladder/contracts';
import {
  buildEngineCards,
  buildProviderGroups,
  isVerified,
  transportForEngine,
  type ProviderGroup,
} from '@/lib/providers/catalog';
import { useProviderConnection } from '@/lib/providers/use-provider-connection';
import { useActiveWorkspaceId, useWorkspaceCapability } from '@/lib/project/project-context';

type ConnectionState = ReturnType<typeof useProviderConnection>;

type RowProps = Readonly<{ engine: LogicalEngine; ready: boolean; lead?: ReactNode }>;

export function ProviderKeyRow({ engine, ready, lead }: RowProps) {
  const catalogQuery = useQuery(providerQueries.catalog());
  const workspaceId = useActiveWorkspaceId();
  const connectionsQuery = useQuery({
    ...providerQueries.connections(workspaceId),
    enabled: workspaceId !== null,
  });
  const statesQuery = useQuery({
    ...providerQueries.states(workspaceId),
    enabled: workspaceId !== null,
  });
  const groups = buildProviderGroups(
    buildEngineCards(catalogQuery.data, statesQuery.data?.providers),
  );
  const transport = transportForEngine(groups, engine);
  const group = groups.find((candidate) => candidate.transport === transport);
  if (catalogQuery.isError || connectionsQuery.isError) {
    return (
      <RowFrame lead={lead}>
        <Text as="p" variant="caption">
          Could not load the saved key.
        </Text>
        <Button
          variant="quiet"
          pending={catalogQuery.isFetching || connectionsQuery.isFetching}
          onClick={() => {
            if (catalogQuery.isError) void catalogQuery.refetch();
            if (connectionsQuery.isError) void connectionsQuery.refetch();
          }}
        >
          Retry
        </Button>
      </RowFrame>
    );
  }
  if (!group || !catalogQuery.data || !connectionsQuery.data) {
    return (
      <RowFrame lead={lead}>
        <Input aria-label="API key" disabled placeholder="Loading…" />
        <span />
      </RowFrame>
    );
  }
  return <KeyForm group={group} connections={connectionsQuery.data} ready={ready} lead={lead} />;
}

function RowFrame({ lead, children }: Readonly<{ lead?: ReactNode; children: ReactNode }>) {
  return (
    <Columns template={lead ? 'engine-key' : 'field-action'} gap="item" align="center">
      {lead}
      {children}
    </Columns>
  );
}

function rowTemplate(lead: ReactNode, basic: boolean) {
  if (lead) return 'engine-key';
  return basic ? 'pair-action' : 'field-action';
}

function KeyForm({
  group,
  connections,
  ready,
  lead,
}: Readonly<{
  group: ProviderGroup;
  connections: ProviderConnection[];
  ready: boolean;
  lead?: ReactNode;
}>) {
  const canManage = useWorkspaceCapability('manage_credentials');
  const state = useProviderConnection({ group, connections });
  const { saveMutation, testResult } = state;
  const basic = state.credentialShape === 'basic';
  return (
    <Stack gap="item">
      <Columns template={rowTemplate(lead, basic)} gap="item" align="center">
        {lead}
        {canManage ? (
          <KeyFields state={state} label={group.label} basic={basic} />
        ) : (
          <Text as="p" variant="caption">
            Ask a workspace owner to connect {group.label}.
          </Text>
        )}
        <KeyAction state={state} ready={ready} canManage={canManage} />
      </Columns>
      <Notice kind="mutation" error={saveMutation.error} act="save the connection" />
      {testResult?.status === 'failed' ? (
        <Notice tone="negative">{testResult.message}</Notice>
      ) : null}
    </Stack>
  );
}

function KeyFields({
  state,
  label,
  basic,
}: Readonly<{ state: ConnectionState; label: string; basic: boolean }>) {
  const stored = state.configured ? '•••••••• stored' : undefined;
  if (!basic)
    return (
      <Input
        type="password"
        autoComplete="off"
        aria-label={`${label} API key`}
        startContent="API key"
        placeholder={stored ?? 'Paste your key'}
        value={state.apiKey}
        onChange={(event) => state.setApiKey(event.target.value)}
      />
    );
  return (
    <>
      <Input
        type="text"
        autoComplete="off"
        aria-label={`${label} API login`}
        startContent="Login"
        placeholder={stored ?? 'API login'}
        value={state.apiLogin}
        onChange={(event) => state.setApiLogin(event.target.value)}
      />
      <Input
        type="password"
        autoComplete="off"
        aria-label={`${label} API password`}
        startContent="Password"
        placeholder={stored ?? 'API password'}
        value={state.apiPassword}
        onChange={(event) => state.setApiPassword(event.target.value)}
      />
    </>
  );
}

function KeyAction({
  state,
  ready,
  canManage,
}: Readonly<{ state: ConnectionState; ready: boolean; canManage: boolean }>) {
  const { saveMutation } = state;
  if (state.hasCredentialInput || saveMutation.isPending)
    return (
      <Button
        pending={saveMutation.isPending}
        pendingLabel="Testing…"
        disabled={state.busy || state.hasPartialCredentialInput}
        onClick={() => saveMutation.mutate()}
      >
        Save & test
      </Button>
    );
  if (canManage && !ready && isVerified(state.connection))
    return (
      <Inline>
        <Button disabled={state.busy} onClick={() => saveMutation.mutate()}>
          Enable
        </Button>
      </Inline>
    );
  return <KeyStatus ready={ready} configured={state.configured} />;
}

function KeyStatus({ ready, configured }: Readonly<{ ready: boolean; configured: boolean }>) {
  return <Inline>{statusMark({ ready, configured })}</Inline>;
}

function statusMark({ ready, configured }: Readonly<{ ready: boolean; configured: boolean }>) {
  if (ready) return <StatusMark tone="positive">Connected</StatusMark>;
  if (configured) return <StatusMark tone="negative">Not working</StatusMark>;
  return <StatusMark tone="neutral">Not connected</StatusMark>;
}
