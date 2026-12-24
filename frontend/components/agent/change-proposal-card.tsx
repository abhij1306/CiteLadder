import { useMutation } from '@tanstack/react-query';
import { useRef } from 'react';

import { ProposalRows } from '@/components/agent/proposal-rows';
import { Button } from '@/components/ui/button';
import { DraftSheet } from '@/components/ui/draft-sheet';
import { Notice } from '@/components/ui/notice';
import { Text } from '@/components/ui/typography';
import { agentMutations, type AgentMessage } from '@/lib/api/agent';
import { httpErrorStatus } from '@/lib/api/errors';
import { markHidden } from '@/lib/agent/hidden-characters';
import { useWorkspaceCapability } from '@/lib/project/project-context';
import { QuietLink } from '@/components/ui/actions';

type ChangeProposal = Extract<AgentMessage['proposals'][number], { kind: 'change' }>;

const spendRow = (spend: string | null) => (spend ? [{ label: 'Spends', value: spend }] : []);

function ProposalFacts({ proposal, open }: Readonly<{ proposal: ChangeProposal; open: boolean }>) {
  return (
    <>
      {open && proposal.rows.some((row) => row.flagged) ? (
        <Notice tone="warning">
          Highlighted prompts don’t match this brand’s products or topics. Check them before you
          confirm.
        </Notice>
      ) : null}
      <ProposalRows rows={[...proposal.rows, ...spendRow(proposal.spend)]} />
    </>
  );
}

function OpensLink({ opens }: Readonly<{ opens: ChangeProposal['opens'] }>) {
  if (!opens) return null;
  return <QuietLink href={opens.path}>{opens.label}</QuietLink>;
}

function Refusal({
  error,
  refusal,
}: Readonly<{ error: Error | null; refusal: ChangeProposal['refusal'] }>) {
  if (error) return <Notice kind="mutation" error={error} act="make this change" />;
  if (!refusal) return null;
  return (
    <Text as="p" variant="caption">
      The last confirm was refused: {refusal}
    </Text>
  );
}

export function ChangeProposalCard({
  workspaceId,
  chatId,
  messageId,
  proposal,
}: Readonly<{
  workspaceId: string;
  chatId: string;
  messageId: string;
  proposal: ChangeProposal;
}>) {
  const mayWrite = useWorkspaceCapability('write');
  const decide = useMutation(agentMutations.decideProposal(workspaceId));
  const gone = decide.isError && httpErrorStatus(decide.error) === 404;
  const outcome = gone ? 'unavailable' : proposal.outcome;
  const title = markHidden(proposal.title);
  const shown = <ProposalFacts proposal={proposal} open={outcome === 'open'} />;
  const sheet = useRef<HTMLElement>(null);
  const hold = (node: HTMLElement | null) => {
    sheet.current = node;
  };
  const submit = (decision: 'confirm' | 'dismiss') =>
    decide.mutate(
      { chatId, messageId, index: proposal.index, decision },
      { onSuccess: () => sheet.current?.focus() },
    );
  const pending = (decision: 'confirm' | 'dismiss') =>
    decide.isPending && decide.variables?.decision === decision;
  switch (outcome) {
    case 'executed':
      return (
        <DraftSheet
          ref={hold}
          tabIndex={-1}
          title={title}
          state="accepted"
          marker="Done"
          actions={<OpensLink opens={proposal.opens} />}
        >
          {shown}
        </DraftSheet>
      );
    case 'dismissed':
      return <DraftSheet ref={hold} tabIndex={-1} title={title} state="declined" />;
    case 'unavailable':
      return (
        <DraftSheet
          ref={hold}
          tabIndex={-1}
          title={title}
          state="declined"
          marker="No longer available"
        >
          {proposal.refusal ? (
            <Text as="p" variant="caption">
              {proposal.refusal}
            </Text>
          ) : null}
        </DraftSheet>
      );
    case 'open':
      return (
        <DraftSheet
          ref={hold}
          tabIndex={-1}
          title={title}
          state="draft"
          marker="Proposed change"
          actions={
            mayWrite ? (
              <>
                <Button
                  variant="primary"
                  disabled={decide.isPending}
                  pending={pending('confirm')}
                  pendingLabel="Confirming…"
                  onClick={() => submit('confirm')}
                >
                  Confirm
                </Button>
                <Button
                  variant="quiet"
                  disabled={decide.isPending}
                  pending={pending('dismiss')}
                  pendingLabel="Dismissing…"
                  onClick={() => submit('dismiss')}
                >
                  Dismiss
                </Button>
              </>
            ) : null
          }
        >
          {shown}
          {mayWrite ? null : (
            <Text as="p" variant="caption">
              Editors only.
            </Text>
          )}
          <Refusal error={decide.error} refusal={proposal.refusal} />
        </DraftSheet>
      );
    default: {
      const unknown: never = outcome;
      return unknown;
    }
  }
}
