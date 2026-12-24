import { isUnread } from '@/components/ui/retained-read';
import { useQueries, useQuery } from '@tanstack/react-query';

import {
  integrationsQueries,
  isAnalyticsConnection,
  type AnalyticsConnection,
  type IntegrationProperty,
  type IntegrationPropertyMapping,
  type IntegrationProvider,
} from '@/lib/api/integrations';
import { isGrantGone } from '@/components/settings/grant-model';

export type SourceStep =
  | { kind: 'connect' }
  | { kind: 'reconnect'; connection: AnalyticsConnection }
  | { kind: 'choose'; connection: AnalyticsConnection }
  | { kind: 'ready'; connection: AnalyticsConnection; mapping: IntegrationPropertyMapping };

function sourceStep({
  provider,
  connections,
  mappings,
  projectId,
}: Readonly<{
  provider: IntegrationProvider;
  connections: readonly AnalyticsConnection[];
  mappings: ReadonlyMap<string, readonly IntegrationPropertyMapping[]>;
  projectId: string;
}>): SourceStep {
  const connection = connections.find((item) => item.provider === provider);
  if (!connection || isGrantGone(connection.grant_status)) return { kind: 'connect' };
  if (connection.grant_status !== 'connected') return { kind: 'reconnect', connection };
  const mapping = activeMappingFor(mappings.get(connection.id), projectId);
  return mapping ? { kind: 'ready', connection, mapping } : { kind: 'choose', connection };
}

export function activeMappingFor(
  mappings: readonly IntegrationPropertyMapping[] | undefined,
  projectId: string | null,
): IntegrationPropertyMapping | null {
  return (
    mappings?.find((item) => item.status === 'active' && item.project_id === projectId) ?? null
  );
}

export function ownPropertiesFirst(properties: readonly IntegrationProperty[]) {
  return [...properties].sort(
    (a, b) => Number(b.matches_project === true) - Number(a.matches_project === true),
  );
}

export function useDataSources(
  workspaceId: string | null,
  projectId: string | null,
  providers: readonly IntegrationProvider[],
) {
  const connections = useQuery({
    ...integrationsQueries.connections(workspaceId),
    enabled: Boolean(workspaceId),
  });
  const relevant = providers.flatMap((provider) => {
    const connection = connections.data?.find((item) => item.provider === provider);
    return connection?.grant_status === 'connected' ? [connection] : [];
  });
  const mappingQueries = useQueries({
    queries: relevant.map((connection) => integrationsQueries.mappings(workspaceId, connection.id)),
  });
  const mappings = new Map(
    relevant.map((connection, index) => [connection.id, mappingQueries[index]?.data ?? []]),
  );
  const loading =
    connections.isLoading || mappingQueries.some((query) => query.isLoading && !query.data);
  const steps = new Map(
    providers.map((provider): [IntegrationProvider, SourceStep] => [
      provider,
      projectId
        ? sourceStep({
            provider,
            connections: (connections.data ?? []).filter(isAnalyticsConnection),
            mappings,
            projectId,
          })
        : { kind: 'connect' },
    ]),
  );
  const failed = [connections, ...mappingQueries].filter((query) => query.isError);
  return {
    loading,
    error: failed.find((query) => isUnread(query))?.error ?? null,
    stale: failed.find((query) => !isUnread(query)) ?? null,
    retry: () => {
      for (const query of failed) void query.refetch();
    },
    steps,
  };
}

export const SOURCE_STEP_LABELS = {
  connect: 'Not connected',
  choose: 'No property selected',
  reconnect: 'Reconnect needed',
} as const satisfies Record<Exclude<SourceStep['kind'], 'ready'>, string>;

type SourceRead = SourceStep | { kind: 'loading' } | { kind: 'failed' };

export function useSourceRead(
  workspaceId: string,
  projectId: string,
  provider: IntegrationProvider,
): SourceRead {
  const sources = useDataSources(workspaceId, projectId, [provider]);
  if (sources.loading) return { kind: 'loading' };
  if (sources.error) return { kind: 'failed' };
  return sources.steps.get(provider) ?? { kind: 'loading' };
}

export function useSourceStep(
  workspaceId: string,
  projectId: string,
  provider: IntegrationProvider,
): SourceStep | null {
  const read = useSourceRead(workspaceId, projectId, provider);
  return read.kind === 'loading' || read.kind === 'failed' ? null : read;
}

const OAUTH_ERRORS: Record<string, string> = {
  oauth_exchange_failed: 'The consent screen was cancelled or did not finish. Try again.',
  oauth_state_invalid:
    'The connect link expired or was opened in a different browser. Start again from here.',
  capability_not_granted: 'Merchant Center needs a plan that includes Commerce.',
  oauth_not_configured: 'This connection is not available right now. Contact support.',
  oauth_revocation_in_progress:
    'The previous connection is still being disconnected. Wait a minute, then connect again.',
  oauth_scope_missing: 'The permission was not granted. Connect again and allow access.',
  oauth_account_mismatch: 'Connect with the Google account that is already connected.',
};

export function oauthErrorMessage(code: string): string {
  return OAUTH_ERRORS[code] ?? 'The connection could not be completed. Try again.';
}
