import { isUnread, StaleNotice } from '@/components/ui/retained-read';
import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';

import { Button } from '@/components/ui/button';
import { Disclosure } from '@/components/ui/disclosure';
import { Textarea } from '@/components/ui/textarea';
import { LedgerItem, LedgerList } from '@/components/ui/ledger-list';
import { MessageSquare, Plus } from '@/lib/icons';
import { commerceMutations } from '@/lib/api/commerce';
import { LaunchDialog } from '@/components/runs/launch-dialog';
import { ProjectLink } from '@/components/ui/project-link';
import { useRunEvents } from '@/lib/runs/use-run-events';
import { CategoryMatrixSheet } from './category-matrix-sheet';
import { sameTarget } from '@/lib/products/targets';

import type { CommerceQueries } from './commerce-queries';
import { useActiveWorkspaceId, useWorkspaceCapability } from '@/lib/project/project-context';
import { Notice, readErrorProps } from '@/components/ui/notice';
import { StateBlock } from '@/components/ui/state-block';
import { Section, SectionHeader, SectionTitle } from '@/components/ui/section';
import { Icon } from '@/components/ui/icon';
import { PromptApproval } from './prompt-approval';

export function SetupPrompts({
  projectId,
  categoryId,
  categoryLabel,
  query,
}: Readonly<{
  projectId: string;
  categoryId: string;
  categoryLabel: string;
  query: CommerceQueries['buyerPrompts'];
}>) {
  const target = { kind: 'category', id: categoryId } as const;
  const workspaceId = useActiveWorkspaceId();
  const [text, setText] = useState('');
  const [launchOpen, setLaunchOpen] = useState(false);
  const [launchedAuditId, setLaunchedAuditId] = useState<string | null>(null);
  const [matrixOpen, setMatrixOpen] = useState(false);
  useRunEvents(launchedAuditId, projectId, Boolean(launchedAuditId));
  const scope = { workspaceId, projectId };
  const manual = useMutation(commerceMutations.addBuyerPrompt(scope));
  const addPrompt = () => manual.mutate({ target, text }, { onSuccess: () => setText('') });
  const decide = useMutation(commerceMutations.decideBuyerPrompt(scope));
  const rows = query.data?.filter((row) => sameTarget(row.target, target)) ?? [];
  const approvedIds = rows.reduce<string[]>((ids, row) => {
    if (row.enabled) ids.push(row.id);
    return ids;
  }, []);
  const canRun = useWorkspaceCapability('run');
  const canWrite = useWorkspaceCapability('write');
  const busy = manual.isPending || decide.isPending;
  const failed = [manual.isError, decide.isError].some(Boolean);
  return (
    <Section>
      <SectionHeader
        actions={
          <SetupPromptActions
            busy={busy}
            loaded={Boolean(query.data)}
            approved={approvedIds.length}
            canRun={canRun}
            onMatrix={() => setMatrixOpen(true)}
            onLaunch={() => setLaunchOpen(true)}
          />
        }
      >
        <SectionTitle>Prompts that measure it</SectionTitle>
      </SectionHeader>
      {failed ? <Notice tone="negative">The buyer-prompt update failed. Try again.</Notice> : null}
      {launchedAuditId ? (
        <Notice tone="info">
          Audit launched. The metrics update when it finishes.{' '}
          <ProjectLink href={`/runs/${launchedAuditId}`}>View the run</ProjectLink>
        </Notice>
      ) : null}
      <CategoryMatrixSheet
        projectId={projectId}
        categoryId={categoryId}
        categoryLabel={categoryLabel}
        rows={rows}
        open={matrixOpen}
        onOpenChange={setMatrixOpen}
      />
      {canRun ? (
        <LaunchDialog
          open={launchOpen}
          onOpenChange={setLaunchOpen}
          projectId={projectId}
          fixedPromptIds={approvedIds}
          promptSelectionLabel={`${approvedIds.length} approved prompts for ${categoryLabel}`}
          auditScope="commerce"
          onLaunched={(audit) => setLaunchedAuditId(audit.id)}
        />
      ) : null}
      <PromptRows
        query={query}
        rows={rows}
        pending={busy}
        onToggle={canWrite ? (id, approved) => decide.mutate({ id, approved }) : undefined}
      />
      {canWrite ? (
        <ManualPrompt text={text} onText={setText} busy={busy} onAdd={addPrompt} />
      ) : null}
    </Section>
  );
}

function SetupPromptActions({
  busy,
  loaded,
  approved,
  canRun,
  onMatrix,
  onLaunch,
}: Readonly<{
  busy: boolean;
  loaded: boolean;
  approved: number;
  canRun: boolean;
  onMatrix: () => void;
  onLaunch: () => void;
}>) {
  return (
    <>
      <Button variant="secondary" disabled={busy || !loaded} onClick={onMatrix}>
        Shopping prompts matrix
      </Button>
      {canRun ? (
        <Button variant="secondary" disabled={!approved || busy} onClick={onLaunch}>
          Review and launch
        </Button>
      ) : null}
    </>
  );
}

function ManualPrompt({
  text,
  onText,
  busy,
  onAdd,
}: Readonly<{ text: string; onText: (text: string) => void; busy: boolean; onAdd: () => void }>) {
  return (
    <Disclosure title="Add a prompt manually">
      <Textarea
        aria-label="Manual buyer prompt"
        value={text}
        onChange={(event) => onText(event.target.value)}
        placeholder="best instant read thermometer for grilling under $50"
      />
      <div>
        <Button variant="secondary" disabled={!text.trim() || busy} onClick={onAdd}>
          <Icon icon={Plus} />
          Add prompt
        </Button>
      </div>
    </Disclosure>
  );
}

function PromptRows({
  query,
  rows,
  pending,
  onToggle,
}: Readonly<{
  query: CommerceQueries['buyerPrompts'];
  rows: NonNullable<CommerceQueries['buyerPrompts']['data']>;
  pending: boolean;
  onToggle?: (id: string, approved: boolean) => void;
}>) {
  if (isUnread(query))
    return (
      <Notice
        kind="read"
        {...readErrorProps(query)}
        title="Couldn't load prompts"
        fallback="Buyer prompts could not be loaded."
      />
    );
  if (query.isPending)
    return <StateBlock kind="loading" label="Loading prompts" shape={{ kind: 'list' }} />;
  if (!rows.length) {
    return (
      <>
        <StaleNotice read={query} subject="prompts" />
        <StateBlock
          kind="empty"
          icon={MessageSquare}
          heading="No prompts written for this category yet"
          headingLevel={3}
        />
      </>
    );
  }
  return (
    <>
      <StaleNotice read={query} subject="prompts" />
      <LedgerList>
        {rows.map((row) => (
          <LedgerItem
            key={row.id}
            title={row.text}
            meta={
              <PromptApproval
                enabled={row.enabled}
                disabled={pending}
                onDecide={onToggle ? (approved) => onToggle(row.id, approved) : undefined}
              />
            }
          />
        ))}
      </LedgerList>
    </>
  );
}
