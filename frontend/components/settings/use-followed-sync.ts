import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';

import {
  integrationsQueries,
  refreshImportedReads,
  type AnalyticsConnection,
  type IntegrationPropertyMapping,
} from '@/lib/api/integrations';
import { isSyncInFlight, pollSyncRun, SYNC_RUN_STATES } from '@/lib/integrations/status';
import { useOnSettle } from '@/lib/jobs/use-on-settle';

function persistedSync(
  connection: AnalyticsConnection,
  mapping: IntegrationPropertyMapping | null,
) {
  const latest = connection.grant_status === 'connected' ? mapping?.latest_sync : null;
  return {
    latest: latest?.id ?? null,
    active: Boolean(latest && SYNC_RUN_STATES[latest.status].active),
    failed: latest?.status === 'failed' ? latest.id : null,
  };
}

function useFollowedId(source: {
  mappingId: string | null;
  latest: string | null;
  active: boolean;
}) {
  const { mappingId, latest, active } = source;
  const [followed, setFollowed] = useState({ ...source, id: active ? latest : null });
  if (
    followed.mappingId !== mappingId ||
    followed.latest !== latest ||
    followed.active !== active
  ) {
    const kept = followed.id === latest ? latest : null;
    setFollowed({ ...source, id: active ? latest : kept });
  }
  const follow = (id: string) => setFollowed((current) => ({ ...current, id }));
  return [followed.id, follow] as const;
}

export function useFollowedSync(
  connection: AnalyticsConnection,
  mapping: IntegrationPropertyMapping | null,
) {
  const client = useQueryClient();
  const { failed, ...latest } = persistedSync(connection, mapping);
  const [followedId, follow] = useFollowedId({ mappingId: mapping?.id ?? null, ...latest });
  const runQuery = useQuery({
    ...integrationsQueries.sync(connection.workspace_id, connection.id, followedId ?? failed),
    refetchInterval: (query) => pollSyncRun(query.state.data),
  });
  const run = runQuery.data ?? null;
  const inFlight = run !== null && isSyncInFlight(run);
  const active = run !== null && SYNC_RUN_STATES[run.status].active;
  useOnSettle(run && !inFlight ? followedId : null, () => void refreshImportedReads(client));
  return { run, active, inFlight, follow };
}
