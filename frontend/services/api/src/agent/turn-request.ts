import type { AgentAttachment } from '@citeladder/contracts/agent';
import { z } from 'zod';
import { fingerprint } from '../crypto-text.ts';
import type { Database } from '../db/database.ts';
import { jsonObject } from '../db/json.ts';
import { notFound } from '../errors.ts';
import type { ApprovedRef } from './context.ts';
import { agentPolicy, AgentError, type Chat, type Json, type Scope } from './contracts.ts';
import type { RequestedChoice } from './model-choice.ts';

const messageSchema = z.string().trim().min(1).max(agentPolicy.message_max_chars);
export type TurnInput = {
  chatId?: string;
  message: string;
  key: string;
  skillId?: string | null;
  workflowId?: string;
  actionId?: string;
  refs?: Record<string, Json>;
  mentionIds?: string[];
  attachments?: AgentAttachment[];
  choice?: RequestedChoice;
  connectorsOff?: string[];
  approved?: ApprovedRef;
};

function choiceIdentity(choice: RequestedChoice = {}) {
  return { model: choice.model ?? null, effort: choice.effort ?? null };
}
function connectorIdentity(input: TurnInput) {
  return { connectors_off: input.connectorsOff ?? null, approved: input.approved ?? null };
}
function requestIdentity(scope: Scope, input: TurnInput) {
  const choice = { ...choiceIdentity(input.choice), ...connectorIdentity(input) };
  if (input.chatId)
    return {
      op: 'send_message',
      chat: input.chatId,
      content: input.message,
      skill: input.skillId === undefined ? { mode: 'inherit' } : input.skillId,
      workflow: input.workflowId ?? null,
      mentions: input.mentionIds ?? [],
      attachments: input.attachments ?? [],
      ...choice,
    };
  return {
    op: 'create_chat',
    project: scope.projectId,
    content: input.message,
    skill: input.skillId === undefined ? { mode: 'inherit' } : input.skillId,
    workflow: input.workflowId ?? null,
    action: input.actionId ?? null,
    context: input.refs ?? {},
    mentions: input.mentionIds ?? [],
    attachments: input.attachments ?? [],
    ...choice,
  };
}
export async function replayedRun(
  db: Database,
  scope: Scope,
  { key, hash }: { key: string; hash: string },
) {
  const replay = await db
    .selectFrom('agent_runs')
    .selectAll()
    .where('workspace_id', '=', scope.workspaceId)
    .where('idempotency_key', '=', key)
    .executeTakeFirst();
  if (!replay) return undefined;
  if (replay.project_id !== scope.projectId) throw notFound('Run');
  if (replay.user_id !== scope.userId) throw new AgentError('agent_idempotency_conflict');
  if (replay.request_fingerprint !== hash) throw new AgentError('agent_idempotency_conflict');
  return replay;
}

export function admitTurn(scope: Scope, raw: TurnInput) {
  const input = { ...raw, message: messageSchema.parse(raw.message) };
  z.string().trim().min(1).max(agentPolicy.idempotency_key_max_chars).parse(input.key);
  return { input, hash: fingerprint(requestIdentity(scope, input)) };
}

export function chatRefs(chat: Chat) {
  return z
    .record(z.string(), z.json())
    .parse(jsonObject(chat.context_refs, 'agent_chats.context_refs'));
}

export function sameRefs(a: Record<string, Json>, b: Record<string, Json>) {
  return fingerprint(a) === fingerprint(b);
}
