import { useEffect, useMemo, useState, type ReactNode } from 'react';

import { LiveActivity } from '@/components/agent/live-activity';
import { skillLabel } from '@/components/agent/skill-picker';
import { threadItems } from '@/components/agent/thread-items';
import { FailureRow, MessageRow, PlacedDocuments } from '@/components/agent/thread-row';
import { useAgentCatalog } from '@/components/agent/use-agent-catalog';
import { Button } from '@/components/ui/button';
import { AgentThread, UserTurn } from '@/components/ui/chat-dock';
import { Disclosure } from '@/components/ui/disclosure';
import { Icon } from '@/components/ui/icon';
import { Inline, Stack } from '@/components/ui/layout';
import { ProjectLink } from '@/components/ui/project-link';
import { Text } from '@/components/ui/typography';
import { JumpList } from '@/components/ui/tree-branch';
import { Sparkles } from '@/lib/icons';
import { scrollBehavior } from '@/lib/accessibility/use-reduced-motion';
import { documentAnchor, latestOutput, outputPlacements } from '@/lib/agent/documents';
import { agentHandoffHref } from '@/lib/agent/handoff';
import { isPageReading, isRunActive, runOutcome } from '@/lib/agent/run-state';
import type { AgentChatDetail, AgentMessage, AgentOutput } from '@/lib/api/agent';
import { MarkdownText } from '@/lib/markdown/markdown';

import './conversation.css';

export function Conversation({
  workspaceId,
  detail,
  renderOutput,
  onRefine,
  onRecover,
  onRetry,
  hasDraft = false,
  canSend,
  pendingMessage = null,
}: Readonly<{
  workspaceId: string;
  detail: AgentChatDetail;
  renderOutput?: (output: AgentOutput) => ReactNode;
  onRefine: (instruction: string) => void;
  onRecover: (message: AgentMessage) => void;
  onRetry: (message: AgentMessage) => void;
  hasDraft?: boolean;
  canSend: boolean;
  pendingMessage?: string | null;
}>) {
  const { skills } = useAgentCatalog();
  const { messages, outputs, latest_run: latestRun } = detail;
  const { output, byMessage, unplaced, items } = useMemo(() => {
    const placements = outputPlacements({ messages, outputs });
    return {
      output: latestOutput({ outputs }),
      ...placements,
      items: threadItems({ messages, latest_run: latestRun }, new Set(placements.byMessage.keys())),
    };
  }, [messages, outputs, latestRun]);
  const deferred = useDeferredAtOpen(detail.chat.id, items.map(itemKey));
  const chat = useMemo(
    () => ({ workspaceId, chatId: detail.chat.id, projectId: detail.chat.project_id }),
    [workspaceId, detail.chat.id, detail.chat.project_id],
  );
  return (
    <AgentThread>
      <ReplyAnnouncement key={detail.chat.id} detail={detail} />
      <ContextUsed context={detail.context} />
      {renderOutput ? <DocumentList outputs={detail.outputs} /> : null}
      <Stack as="ol" gap="workspace" aria-label="Messages" shrinkTrack>
        {items.map((item) =>
          item.kind === 'message' ? (
            <MessageRow
              key={item.message.id}
              message={item.message}
              skill={skillLabel(skills, item.message.skill_id)}
              actions={detail.actions}
              chat={chat}
              deferred={
                deferred.has(item.message.id) &&
                !(Boolean(renderOutput) && byMessage.has(item.message.id))
              }
              outputs={byMessage.get(item.message.id)}
              renderOutput={renderOutput}
            />
          ) : (
            <FailureRow
              key={itemKey(item)}
              item={item}
              actions={detail.actions}
              deferred={deferred.has(itemKey(item))}
            />
          ),
        )}
      </Stack>
      <PlacedDocuments outputs={unplaced} renderOutput={renderOutput} />
      {pendingMessage ? <PendingMessage text={pendingMessage} /> : null}
      <LiveActivity detail={detail} />
      <Inline data-turn-footer="" wrap gap="tight" hideEmpty>
        <TurnActions
          detail={detail}
          canSend={canSend}
          onRetry={onRetry}
          onEdit={onRecover}
          hasDraft={hasDraft}
        />
        {output && canSend && hasFreshDeliverable(detail, output) ? (
          <FollowUps
            kind={output.kind}
            title={output.latest_revision.title}
            actionId={detail.chat.action_id}
            outputId={output.id}
            revisionId={output.latest_revision.id}
            onRefine={onRefine}
          />
        ) : null}
      </Inline>
    </AgentThread>
  );
}

type ThreadItem = ReturnType<typeof threadItems>[number];
const itemKey = (item: ThreadItem) =>
  item.kind === 'message' ? item.message.id : (item.request?.id ?? item.failures[0].id);

function useDeferredAtOpen(chatId: string, keys: readonly string[]): ReadonlySet<string> {
  const atOpen = () => ({ chatId, keys: new Set(keys.slice(0, -4)) });
  const [opened, setOpened] = useState(atOpen);
  if (opened.chatId === chatId) return opened.keys;
  const next = atOpen();
  setOpened(next);
  return next.keys;
}

function ReplyAnnouncement({ detail }: Readonly<{ detail: AgentChatDetail }>) {
  const reply = [...detail.messages].reverse().find((message) => message.role === 'agent');
  const [openedWith] = useState(reply?.id);
  const [announced, setAnnounced] = useState<string | undefined>();
  const busy = isRunActive(detail.latest_run) || isPageReading(detail.page_fetch);
  const fresh = reply && !busy && reply.id !== openedWith && reply.id !== announced ? reply : null;
  const freshId = fresh?.id;
  useEffect(() => {
    if (!freshId) return;
    const timer = setTimeout(() => setAnnounced(freshId), REPLY_ANNOUNCEMENT_MS);
    return () => clearTimeout(timer);
  }, [freshId]);
  return (
    <div aria-live="polite" aria-busy={busy} className="sr-only">
      {fresh ? <MarkdownText markdown={fresh.content} /> : null}
    </div>
  );
}
const REPLY_ANNOUNCEMENT_MS = 5000;

function hasFreshDeliverable(detail: AgentChatDetail, output: AgentOutput): boolean {
  const revision = output.latest_revision;
  const reply = detail.messages.at(-1);
  return (
    revision.author === 'agent' &&
    reply?.role === 'agent' &&
    (output.message_id
      ? output.message_id === reply.id
      : Date.parse(revision.created_at) >= Date.parse(reply.created_at)) &&
    detail.latest_run?.status === 'succeeded'
  );
}

function DocumentList({ outputs }: Readonly<{ outputs: readonly AgentOutput[] }>) {
  if (outputs.length < 2) return null;
  return (
    <JumpList
      label="Documents"
      items={outputs.map((output) => ({
        key: output.id,
        label: `Document ${output.number}: ${output.latest_revision.title}`,
        onJump: () =>
          document
            .getElementById(documentAnchor(output.id))
            ?.scrollIntoView?.({ block: 'start', behavior: scrollBehavior() }),
      }))}
    />
  );
}

function TurnActions({
  detail,
  canSend,
  onRetry,
  onEdit,
  hasDraft,
}: Readonly<{
  detail: AgentChatDetail;
  canSend: boolean;
  onRetry: (message: AgentMessage) => void;
  onEdit: (message: AgentMessage) => void;
  hasDraft: boolean;
}>) {
  const request = [...detail.messages].reverse().find((message) => message.role === 'user');
  const kind = runOutcome(detail.latest_run).kind;
  if (!canSend || !request) return null;
  const ended = ['failed', 'cancelled', 'stopped_at_limit'].includes(kind);
  if (!ended && kind !== 'succeeded') return null;
  return (
    <>
      <Button variant="quiet" onClick={() => onRetry(request)}>
        {ended ? 'Try again' : 'Regenerate'}
      </Button>
      <Button variant="quiet" onClick={() => onEdit(request)}>
        {hasDraft ? 'Replace draft with last request' : 'Edit last request'}
      </Button>
    </>
  );
}

function PendingMessage({ text }: Readonly<{ text: string }>) {
  return (
    <UserTurn
      text={text}
      footer={
        <Text as="output" variant="caption" aria-live="polite">
          Sending…
        </Text>
      }
    />
  );
}

function ContextUsed({ context }: Readonly<{ context: AgentChatDetail['context'] }>) {
  const prompt = context.prompt ?? {};
  const included = promptItems(prompt, 'included_sections');
  const omissions = [...(context.limitations ?? []), ...promptItems(prompt, 'omissions')];
  const labels: Record<string, string> = {
    brand: 'Reviewed business context',
    target_page: 'Target page',
    related_site: 'Related pages',
    opportunity: 'Recommendation',
    demand: 'Demand evidence',
    site_health: 'Page diagnosis',
    search_intelligence: 'Selected Keyword research rows',
    issue_group: 'Selected issue group',
    site_facts: 'Selected crawl robots policy',
    upstream_revision: 'Selected document revision',
  };
  if (!Object.keys(context).length) return null;
  return (
    <Disclosure title="Context used">
      <Stack gap="compact">
        <Text as="p" variant="caption">
          {included.some((section) => labels[String(section)])
            ? included.flatMap((section) => labels[String(section)] ?? []).join(' · ')
            : 'Business context and the chat so far.'}
        </Text>
        {context.instructions ? (
          <Text as="p" variant="caption">
            Project instructions · revision {context.instructions.revision}
          </Text>
        ) : null}
        {context.action ? (
          <Text as="p" variant="caption">
            Action: {context.action.label}
          </Text>
        ) : null}
        {omissions.length > 0 ? (
          <Text as="p" variant="caption">
            Some older context was left out to fit this turn.
          </Text>
        ) : null}
      </Stack>
    </Disclosure>
  );
}
function promptItems(prompt: NonNullable<AgentChatDetail['context']['prompt']>, key: string) {
  const value = prompt[key];
  return Array.isArray(value) ? value : [];
}
function FollowUps({
  kind,
  title,
  actionId,
  outputId,
  revisionId,
  onRefine,
}: Readonly<{
  kind: string;
  title: string;
  actionId: string | null;
  outputId: string;
  revisionId: string;
  onRefine: (instruction: string) => void;
}>) {
  const catalog = useAgentCatalog();
  const presentation = catalog.outputKind(kind);
  const next = (presentation?.next ?? []).flatMap((step) => {
    const workflow = catalog.workflow(step.workflow_id);
    return workflow ? [{ workflow, prompt: `${step.prompt} "${title}".` }] : [];
  });
  if (!presentation) return null;
  return (
    <>
      <Inline as="fieldset" aria-label="Suggested follow-ups" wrap gap="tight">
        {presentation.refinements.map((instruction) => (
          <Button key={instruction} variant="quiet" onClick={() => onRefine(instruction)}>
            <Icon icon={Sparkles} />
            {instruction}
          </Button>
        ))}
      </Inline>
      {next.length > 0 ? (
        <Inline as="nav" aria-label="Next steps" wrap gap="tight">
          {next.map(({ workflow, prompt }) => (
            <Button key={workflow.id} asChild variant="quiet">
              <ProjectLink
                href={agentHandoffHref({
                  actionId,
                  prompt,
                  workflowId: workflow.id,
                  outputRevision: { outputId, revisionId },
                })}
              >
                {workflow.label}
              </ProjectLink>
            </Button>
          ))}
        </Inline>
      ) : null}
    </>
  );
}
