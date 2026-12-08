import { useMutation } from '@tanstack/react-query';
import { useRef, useState } from 'react';

import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { DraftSheet } from '@/components/ui/draft-sheet';
import { FactList } from '@/components/ui/facts';
import { Notice } from '@/components/ui/notice';
import { Text } from '@/components/ui/typography';
import { agentMutations, type AgentMessage } from '@/lib/api/agent';
import { httpErrorStatus } from '@/lib/api/errors';
import { useSessionUser } from '@/lib/auth/session-guard';

type ConnectorProposal = Extract<AgentMessage['proposals'][number], { kind: 'connector' }>;
type Decision = 'confirm' | 'dismiss';

export function ConnectorProposalCard({
  workspaceId,
  chatId,
  messageId,
  proposal,
}: Readonly<{
  workspaceId: string;
  chatId: string;
  messageId: string;
  proposal: ConnectorProposal;
}>) {
  const own = useSessionUser().id === proposal.requested_by;
  const [alwaysAllow, setAlwaysAllow] = useState(false);
  const decide = useMutation(agentMutations.decideProposal(workspaceId));
  const gone = decide.isError && httpErrorStatus(decide.error) === 404;
  const outcome = gone ? 'unavailable' : proposal.outcome;
  const sheet = useRef<HTMLElement>(null);
  const hold = (node: HTMLElement | null) => {
    sheet.current = node;
  };
  const rows = (
    <FactList
      facts={proposal.rows.map((row, index) => ({
        key: `row:${index}`,
        label: row.label,
        value: row.value,
      }))}
      layout="columns"
    />
  );
  const submit = (decision: Decision) =>
    decide.mutate(
      { chatId, messageId, index: proposal.index, decision, alwaysAllow },
      { onSuccess: () => sheet.current?.focus() },
    );
  const pending = (decision: Decision) =>
    decide.isPending && decide.variables?.decision === decision;
  const common = { ref: hold, tabIndex: -1, title: proposal.title } as const;
  switch (outcome) {
    case 'executed':
      return (
        <DraftSheet {...common} state="accepted" marker={`Approved in ${proposal.connector}`}>
          {rows}
        </DraftSheet>
      );
    case 'dismissed':
      return <DraftSheet {...common} state="declined" />;
    case 'unavailable':
      return <DraftSheet {...common} state="declined" marker="No longer available" />;
    case 'open':
      return (
        <DraftSheet
          {...common}
          state="draft"
          marker={`Proposed ${proposal.connector} change`}
          actions={
            own ? (
              <>
                <Button
                  variant="primary"
                  disabled={decide.isPending}
                  pending={pending('confirm')}
                  pendingLabel="Approving…"
                  onClick={() => submit('confirm')}
                >
                  Approve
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
          {rows}
          {own ? (
            <Checkbox
              checked={alwaysAllow}
              onCheckedChange={(checked) => setAlwaysAllow(checked === true)}
              disabled={decide.isPending}
              label={`Always allow ${proposal.title} in ${proposal.connector}`}
            />
          ) : (
            <Text as="p" variant="caption">
              Only the member who asked can approve it. It runs on their {proposal.connector}{' '}
              account.
            </Text>
          )}
          {decide.error ? (
            <Notice
              kind="mutation"
              error={decide.error}
              act={
                decide.variables?.decision === 'dismiss'
                  ? 'dismiss this change'
                  : 'approve this change'
              }
            />
          ) : null}
        </DraftSheet>
      );
    default: {
      const unknown: never = outcome;
      return unknown;
    }
  }
}
