import { Fragment, lazy, memo, type ReactNode } from 'react';

import { ActionChip } from '@/components/agent/action-chip';
import { ActivityChain } from '@/components/agent/activity-chain';
import { EvidenceChips } from '@/components/agent/evidence-chips';
import { ProposalCards } from '@/components/agent/proposal-cards';
import type { threadItems } from '@/components/agent/thread-items';
import { ThreadViewsLoading } from '@/components/agent/thread-view-frame';
import { TurnFailure } from '@/components/agent/turn-failure';
import { turnParts } from '@/components/agent/turn-parts';
import { WebSources } from '@/components/agent/web-sources';
import { AgentTurn, PastedTextChip, UserTurn } from '@/components/ui/chat-dock';
import { CopyButton } from '@/components/ui/copy-button';
import { DisplayTime } from '@/components/ui/display-time';
import { Inline, Stack } from '@/components/ui/layout';
import { LazyIsland } from '@/components/ui/lazy-island';
import { Text } from '@/components/ui/typography';
import { activityRows } from '@/lib/agent/activity';
import { citedActions } from '@/lib/agent/evidence';
import { useAgentTrustedLinks } from '@/lib/agent/trusted-links';
import { documentAnchor } from '@/lib/agent/documents';
import type { AgentChatDetail, AgentMessage, AgentOutput } from '@/lib/api/agent';
import { ContentMarkdown } from '@/lib/markdown/markdown';

const ThreadViews = lazy(() =>
  import('@/components/agent/thread-views').then(({ ThreadViews }) => ({ default: ThreadViews })),
);

type FailureItem = Extract<ReturnType<typeof threadItems>[number], { kind: 'failure' }>;

type MessageRowProps = Readonly<{
  message: AgentMessage;
  skill: string | null;
  actions: AgentChatDetail['actions'];
  chat: Readonly<{ workspaceId: string; chatId: string; projectId: string }>;
  deferred: boolean;
  outputs: readonly AgentOutput[] | undefined;
  renderOutput: ((output: AgentOutput) => ReactNode) | undefined;
}>;

export const MessageRow = memo(function MessageRow({
  message,
  skill,
  actions,
  chat,
  deferred,
  outputs,
  renderOutput,
}: MessageRowProps) {
  return (
    <Stack
      as="li"
      gap="workspace"
      box="shrink"
      shrinkTrack
      data-render-when-visible={deferred ? '' : undefined}
    >
      <MessageBubble
        message={message}
        skill={skill}
        actions={actions}
        after={
          <>
            <ProposalCards
              workspaceId={chat.workspaceId}
              chatId={chat.chatId}
              messageId={message.id}
              proposals={message.proposals}
              actions={actions}
            />
            {message.views.length > 0 ? (
              <LazyIsland
                failed={null}
                label="thread-views"
                defects="surface"
                loading={<ThreadViewsLoading views={message.views} />}
              >
                <ThreadViews
                  scope={{ workspaceId: chat.workspaceId, projectId: chat.projectId }}
                  views={message.views}
                />
              </LazyIsland>
            ) : null}
            <PlacedDocuments outputs={outputs} renderOutput={renderOutput} />
          </>
        }
      />
    </Stack>
  );
}, sameRow);

function sameRow(prev: MessageRowProps, next: MessageRowProps): boolean {
  return (
    prev.message === next.message &&
    prev.skill === next.skill &&
    prev.actions === next.actions &&
    prev.chat === next.chat &&
    prev.deferred === next.deferred &&
    prev.renderOutput === next.renderOutput &&
    sameItems(prev.outputs, next.outputs)
  );
}

function sameItems(left: readonly AgentOutput[] = [], right: readonly AgentOutput[] = []) {
  return left.length === right.length && left.every((item, index) => item === right[index]);
}

export function PlacedDocuments({
  outputs,
  renderOutput,
}: Readonly<Pick<MessageRowProps, 'outputs' | 'renderOutput'>>) {
  if (!renderOutput || !outputs) return null;
  return outputs.map((output) => (
    <div key={output.id} id={documentAnchor(output.id)} className="min-w-0">
      {renderOutput(output)}
    </div>
  ));
}

export function FailureRow({
  item,
  actions,
  deferred,
}: Readonly<{ item: FailureItem; actions: AgentChatDetail['actions']; deferred: boolean }>) {
  return (
    <Stack
      as="li"
      gap="workspace"
      box="shrink"
      shrinkTrack
      data-render-when-visible={deferred ? '' : undefined}
    >
      {item.request ? (
        <MessageBubble message={item.request} skill={null} actions={actions} />
      ) : null}
      <TurnFailure failures={item.failures} outcome={item.outcome} />
    </Stack>
  );
}

function MessageBubble({
  message,
  skill,
  actions,
  after,
}: Readonly<{
  message: AgentMessage;
  skill: string | null;
  actions: AgentChatDetail['actions'];
  after?: ReactNode;
}>) {
  const trustedLinks = useAgentTrustedLinks(message.web_sources);
  if (message.role === 'user')
    return (
      <UserTurn
        text={message.content}
        footer={
          <>
            {message.attachments.length > 0 ? (
              <Inline as="ul" aria-label="Attachments" wrap>
                {message.attachments.map((attachment, index) => (
                  <PastedTextChip
                    key={index} // NOSONAR
                    text={attachment.text}
                    name={attachment.kind === 'file' ? attachment.name : undefined}
                  />
                ))}
              </Inline>
            ) : null}
            {message.mentions.length > 0 ? (
              <Inline as="ul" aria-label="Mentioned Actions" wrap>
                {message.mentions.map((mention) => {
                  const action = actions.find((item) => item.id === mention.id);
                  return (
                    <li key={mention.id} className="min-w-0">
                      {action ? (
                        <ActionChip action={action} prefix="@" />
                      ) : (
                        <Text variant="caption" box="block" wrap="truncate">
                          @{mention.label}
                        </Text>
                      )}
                    </li>
                  );
                })}
              </Inline>
            ) : null}
          </>
        }
      />
    );
  const chips = citedActions(message.evidence_refs, actions).map((action) => ({
    text: action.target_label,
    render: () => <ActionChip action={action} />,
  }));
  return (
    <AgentTurn
      time={<DisplayTime value={message.created_at} />}
      meta={skill ? `Skill: ${skill}` : undefined}
    >
      {turnParts(message).map((part) => {
        switch (part.kind) {
          case 'steps':
            return <ActivityChain key="steps" rows={activityRows(part.steps)} />;
          case 'text':
            return (
              <ContentMarkdown
                key="text"
                markdown={part.markdown}
                density="compact"
                trustedLinks={trustedLinks}
                chips={chips}
              />
            );
          case 'evidence':
            return (
              <Inline key="evidence" wrap>
                <EvidenceChips refs={part.refs} />
                <CopyButton value={message.content} variant="quiet">
                  Copy reply
                </CopyButton>
              </Inline>
            );
          case 'sources':
            return <WebSources key="sources" sources={part.sources} />;
          case 'outputs':
            return after ? <Fragment key="outputs">{after}</Fragment> : null;
          default: {
            const unknown: never = part;
            return unknown;
          }
        }
      })}
    </AgentTurn>
  );
}
