import { useQuery } from '@tanstack/react-query';

import { BrandMark } from '@/components/ui/brand-mark';
import { Button } from '@/components/ui/button';
import { ChoiceStrip } from '@/components/ui/choice-tile';
import { Inline, Stack } from '@/components/ui/layout';
import { StateBlock } from '@/components/ui/state-block';
import { Text } from '@/components/ui/typography';
import { providerQueries } from '@/lib/api/providers';
import type { LogicalEngine, ProviderConnection } from '@citeladder/contracts';
import {
  buildEngineCards,
  buildProviderGroups,
  transportForEngine,
  TRANSPORT_DOMAINS,
  type ProviderGroup,
} from '@/lib/providers/catalog';
import { useProviderConnection } from '@/lib/providers/use-provider-connection';
import { useActiveWorkspaceId, useWorkspaceCapability } from '@/lib/project/project-context';

import { ProviderConnectionFields } from './provider-connection-fields';
import { TRANSPORT_LOGOS } from './provider-row';

export function ProviderConnectStrip({
  id,
  engine,
  column,
  onClose,
}: Readonly<{ id: string; engine: LogicalEngine; column: number; onClose: () => void }>) {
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
      <ChoiceStrip id={id} label="Connect a provider" column={column}>
        <StateBlock
          kind="error"
          title="Couldn't load providers"
          error={catalogQuery.error ?? connectionsQuery.error}
          fallback="Couldn't load providers. The request failed or timed out."
          onRetry={() => {
            if (catalogQuery.isError) void catalogQuery.refetch();
            if (connectionsQuery.isError) void connectionsQuery.refetch();
          }}
          pending={catalogQuery.isFetching || connectionsQuery.isFetching}
        />
      </ChoiceStrip>
    );
  }
  if (!catalogQuery.data || !connectionsQuery.data) {
    return (
      <ChoiceStrip id={id} label="Connect a provider" column={column}>
        <StateBlock kind="loading" label="Loading providers…" shape={{ kind: 'list' }} />
      </ChoiceStrip>
    );
  }
  if (!group) {
    return (
      <ChoiceStrip id={id} label="Connect a provider" column={column}>
        <Text as="p" variant="body" tone="ink-2">
          This engine has no provider to connect.
        </Text>
      </ChoiceStrip>
    );
  }
  return (
    <ChoiceStrip id={id} label={`Connect ${group.label}`} column={column}>
      <ConnectForm group={group} connections={connectionsQuery.data} onClose={onClose} />
    </ChoiceStrip>
  );
}

function ConnectForm({
  group,
  connections,
  onClose,
}: Readonly<{ group: ProviderGroup; connections: ProviderConnection[]; onClose: () => void }>) {
  const canManage = useWorkspaceCapability('manage_credentials');
  const state = useProviderConnection({ group, connections, onSaved: onClose });
  const { busy, configured, hasCredentialInput, hasPartialCredentialInput, saveMutation } = state;
  return (
    <Stack gap="compact">
      <Inline gap="compact">
        <BrandMark
          name={group.label}
          logoUrl={TRANSPORT_LOGOS[group.transport]}
          websiteUrl={TRANSPORT_DOMAINS[group.transport]}
        />
        <Text as="h3" variant="label">
          Connect {group.label}
        </Text>
        <Text as="p" variant="caption" box="shrink">
          for {group.engines.map((card) => card.label).join(', ')}
        </Text>
      </Inline>
      {canManage ? (
        <Inline gap="compact" align="end" wrap>
          <Stack gap="compact" box="fill">
            <ProviderConnectionFields state={state} />
          </Stack>
          <Button type="button" variant="quiet" onClick={onClose}>
            Cancel
          </Button>
          <Button
            pending={saveMutation.isPending}
            pendingLabel="Saving & testing…"
            type="button"
            variant="primary"
            onClick={() => saveMutation.mutate()}
            disabled={busy || hasPartialCredentialInput || (!hasCredentialInput && !configured)}
          >
            Save & test
          </Button>
        </Inline>
      ) : (
        <Inline gap="compact" justify="between">
          <Text as="p" variant="body" tone="ink-2">
            Ask a workspace owner to connect {group.label}.
          </Text>
          <Button type="button" variant="quiet" onClick={onClose}>
            Close
          </Button>
        </Inline>
      )}
    </Stack>
  );
}
