import { isUnread, StaleNotice } from '@/components/ui/retained-read';
import { SectionBleed } from '@/components/ui/section';
import { useProviderGroups } from '@/lib/providers/use-provider-groups';

import { ProviderRow } from './provider-row';
import { StateBlock } from '@/components/ui/state-block';

export function ProviderList() {
  const { catalogQuery, connectionsQuery, groups } = useProviderGroups();

  if (isUnread(catalogQuery) || isUnread(connectionsQuery)) {
    return (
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
    );
  }
  if (catalogQuery.isLoading || connectionsQuery.isLoading) {
    return <StateBlock kind="loading" label="Loading providers…" shape={{ kind: 'list' }} />;
  }

  const connections = connectionsQuery.data ?? [];
  return (
    <>
      <StaleNotice read={catalogQuery} subject="providers" />
      <StaleNotice read={connectionsQuery} subject="provider connections" />
      <SectionBleed as="ul" rows>
        {groups.map((group) => (
          <ProviderRow key={group.transport} group={group} connections={connections} />
        ))}
      </SectionBleed>
    </>
  );
}
