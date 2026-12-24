import { isUnread, StaleNotice } from '@/components/ui/retained-read';
import { useMutation } from '@tanstack/react-query';

import { StatusMark } from '@/components/ui/status-mark';
import { Button } from '@/components/ui/button';
import { LedgerItem, LedgerList } from '@/components/ui/ledger-list';
import { TextLink } from '@/components/ui/text-link';
import { Users } from '@/lib/icons';
import { commerceMutations } from '@/lib/api/commerce';
import type { useCompetitorDiscovery } from '@/lib/products/competitor-discovery';

import type { CommerceQueries } from './commerce-queries';
import { competitorHost, competitorState, discoveryMessage } from './commerce-format';
import { useProjectScope } from '@/lib/project/active-project-scope';
import { useWorkspaceCapability } from '@/lib/project/project-context';
import { sameTarget } from '@/lib/products/targets';
import { Notice, readErrorProps } from '@/components/ui/notice';
import { StateBlock } from '@/components/ui/state-block';
import { Section, SectionHeader, SectionTitle } from '@/components/ui/section';

type Discovery = ReturnType<typeof useCompetitorDiscovery>;
type CategoryTarget = Readonly<{ kind: 'category'; id: string }>;

function forTarget(
  rows: NonNullable<CommerceQueries['competitors']['data']>,
  target: CategoryTarget,
) {
  return rows.filter(
    (row) =>
      row.target_kind !== null &&
      row.target_id !== null &&
      sameTarget({ kind: row.target_kind, id: row.target_id }, target),
  );
}

export function SetupCompetitors({
  projectId,
  target,
  query,
  discovery,
}: Readonly<{
  projectId: string;
  target: CategoryTarget;
  query: CommerceQueries['competitors'];
  discovery: Discovery;
}>) {
  const { workspaceId } = useProjectScope();
  const decide = useMutation(commerceMutations.decideCompetitor({ workspaceId, projectId }));
  const canRun = useWorkspaceCapability('run');
  const canWrite = useWorkspaceCapability('write');
  const tasks = discovery.tasks.filter((task) => sameTarget(task.target, target));
  const running = tasks.some((task) => !task.terminal);
  const rows = query.data ? forTarget(query.data, target) : [];
  return (
    <Section>
      <SectionHeader
        actions={
          canRun ? (
            <Button
              pending={running}
              pendingLabel="Finding…"
              variant="secondary"
              disabled={discovery.discover.isPending || running}
              onClick={() => discovery.discover.mutate([target])}
            >
              Find competitors
            </Button>
          ) : undefined
        }
      >
        <SectionTitle>Competitors</SectionTitle>
      </SectionHeader>
      {tasks.map((task) =>
        task.status === 'failed' ? (
          <Notice
            kind="mutation"
            key={task.id}
            notice={{
              message: discoveryMessage(task.status, task.target.kind, task.error_code),
              retryable: false,
            }}
            recovery={
              canRun ? (
                <Button
                  type="button"
                  variant="secondary"
                  disabled={discovery.discover.isPending || running}
                  onClick={() => discovery.discover.mutate([target])}
                >
                  Find again
                </Button>
              ) : undefined
            }
          />
        ) : (
          <Notice key={task.id} tone="info">
            {discoveryMessage(task.status, task.target.kind, task.error_code)}
          </Notice>
        ),
      )}
      <Notice kind="mutation" error={discovery.discover.error} act="start competitor discovery" />
      <Notice kind="mutation" error={decide.error} act="save the competitor decision" />
      <CompetitorRows
        query={query}
        rows={rows}
        running={running}
        pending={decide.isPending}
        onDecide={canWrite ? (id, decision) => decide.mutate({ id, decision }) : undefined}
      />
    </Section>
  );
}

function CompetitorRows({
  query,
  rows,
  running,
  pending,
  onDecide,
}: Readonly<{
  query: CommerceQueries['competitors'];
  rows: NonNullable<CommerceQueries['competitors']['data']>;
  running: boolean;
  pending: boolean;
  onDecide?: (id: string, decision: 'approved' | 'rejected') => void;
}>) {
  if (isUnread(query))
    return (
      <Notice
        kind="read"
        {...readErrorProps(query)}
        title="Couldn't load competitors"
        fallback="Competitors could not be loaded."
      />
    );
  if (query.isPending)
    return <StateBlock kind="loading" label="Loading competitors" shape={{ kind: 'list' }} />;
  if (!rows.length) {
    return (
      <>
        <StaleNotice read={query} subject="competitors" />
        <StateBlock
          kind="empty"
          icon={Users}
          heading={running ? 'Looking for competitors…' : 'No candidates yet'}
          headingLevel={3}
        />
      </>
    );
  }
  return (
    <>
      <StaleNotice read={query} subject="competitors" />
      <LedgerList>
        {rows.map((row) => (
          <LedgerItem
            key={row.id}
            title={
              <TextLink variant="external" href={row.canonical_url} text="inherit">
                {row.product_name || competitorHost(row.canonical_url)}
              </TextLink>
            }
            caption={[
              row.brand_name,
              competitorHost(row.canonical_url),
              row.source_kind === 'ai_observed' ? 'Seen in prompts' : '',
            ]
              .filter(Boolean)
              .join(' · ')}
            meta={
              <StatusMark tone={competitorState(row.state).tone}>
                {competitorState(row.state).label}
              </StatusMark>
            }
            links={
              row.state === 'pending' && onDecide ? (
                <>
                  <Button
                    variant="quiet"
                    disabled={pending}
                    onClick={() => onDecide(row.id, 'approved')}
                  >
                    Approve
                  </Button>
                  <Button
                    variant="quiet"
                    disabled={pending}
                    onClick={() => onDecide(row.id, 'rejected')}
                  >
                    Reject
                  </Button>
                </>
              ) : undefined
            }
          />
        ))}
      </LedgerList>
    </>
  );
}
