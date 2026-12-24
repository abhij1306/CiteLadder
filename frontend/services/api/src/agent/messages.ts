import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { z } from 'zod';
import { agentAttachmentSchema } from '@citeladder/contracts/agent';
import type { Database } from '../db/database.ts';
import { notFound } from '../errors.ts';
import {
  AgentError,
  agentPolicy,
  type Chat,
  type Json,
  type Run,
  type Scope,
} from './contracts.ts';
import type { TurnInput } from './turn-request.ts';
import { possibleWrites } from './connector-writes.ts';

export async function workspaceChat(db: Database, workspaceId: string, id: string): Promise<Chat> {
  const chat = await db
    .selectFrom('agent_chats')
    .selectAll()
    .where('id', '=', id)
    .where('workspace_id', '=', workspaceId)
    .executeTakeFirst();
  if (!chat) throw notFound('Chat');
  return chat;
}
export async function getChat(db: Database, scope: Scope, id: string, lock = false): Promise<Chat> {
  let query = db
    .selectFrom('agent_chats')
    .selectAll()
    .where('id', '=', id)
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId);
  if (lock) query = query.forUpdate();
  const chat = await query.executeTakeFirst();
  if (!chat) throw notFound('Chat');
  return chat;
}
export async function requireChatRoom(
  db: Database,
  chat: Chat,
  turn: Pick<TurnInput, 'message' | 'attachments' | 'approved'>,
) {
  if (turn.approved) return;
  const stored = await db
    .selectFrom('agent_messages')
    .select(
      sql<string>`coalesce(sum(length(content) + length(attachments::text)
        + length(proposals::text)), 0)::text`.as('chars'),
    )
    .where('workspace_id', '=', chat.workspace_id)
    .where('chat_id', '=', chat.id)
    .executeTakeFirstOrThrow();
  const added = (turn.attachments ?? []).reduce(
    (sum, item) => sum + item.text.length,
    turn.message.length,
  );
  if (Number(stored.chars) + added > agentPolicy.chat_text_max_chars)
    throw new AgentError('agent_chat_full');
}

export async function appendMessage(
  db: Database,
  chat: Chat,
  input: {
    role: 'user' | 'agent';
    content: string;
    userId?: string;
    replyTo?: string;
    skillId?: string | null;
    skillSource?: string | null;
    evidence?: string[];
    webSources?: { url: string; title: string }[];
    steps?: Json[];
    mentions?: Json[];
    attachments?: Json[];
    proposals?: Json[];
    views?: Json[];
  },
) {
  const previous = await db
    .selectFrom('agent_messages')
    .select(sql<number>`coalesce(max(sequence), 0)`.as('last'))
    .where('workspace_id', '=', chat.workspace_id)
    .where('chat_id', '=', chat.id)
    .executeTakeFirstOrThrow();
  return db
    .insertInto('agent_messages')
    .values({
      id: randomUUID(),
      workspace_id: chat.workspace_id,
      project_id: chat.project_id,
      chat_id: chat.id,
      sequence: previous.last + 1,
      role: input.role,
      content: input.content,
      author_user_id: input.userId ?? null,
      reply_to_message_id: input.replyTo ?? null,
      skill_id: input.skillId ?? null,
      skill_source: input.skillSource ?? null,
      evidence_refs: JSON.stringify(input.evidence ?? []),
      web_sources: JSON.stringify(input.webSources ?? []),
      steps: JSON.stringify(input.steps ?? []),
      mentions: JSON.stringify(input.mentions ?? []),
      attachments: JSON.stringify(input.attachments ?? []),
      proposals: JSON.stringify(input.proposals ?? []),
      views: JSON.stringify(input.views ?? []),
      created_at: new Date(),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}
const WRITTEN_UUID =
  '(?<![A-Za-z0-9_])([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![A-Za-z0-9_])';
export async function turnRequest(db: Database, chat: Chat, messageId: string) {
  const request = await db
    .selectFrom('agent_messages')
    .select(['content', 'attachments'])
    .where('workspace_id', '=', chat.workspace_id)
    .where('chat_id', '=', chat.id)
    .where('role', '=', 'user')
    .where('id', '=', messageId)
    .executeTakeFirst();
  if (!request) throw new Error('The turn has no request message');
  const written = await sql<{ id: string }>`
    select distinct lower(found.id[1]) as id
    from agent_messages as message
    cross join lateral (
      select message.content as body
      union all
      select attachment ->> 'text' from jsonb_array_elements(message.attachments) as attachment
    ) as part
    cross join lateral regexp_matches(part.body, ${WRITTEN_UUID}, 'gi') as found(id)
    where message.workspace_id = ${chat.workspace_id}
      and message.chat_id = ${chat.id}
      and message.role = 'user'`.execute(db);
  return {
    request: {
      text: request.content,
      attachments: z.array(agentAttachmentSchema).parse(request.attachments),
    },
    written: written.rows.map(({ id }) => id),
  };
}
const RECOVERY: Record<string, string> = {
  stopped_at_limit:
    'I reached this turn’s step limit before I could finish. Nothing was saved. Narrow the request and try again.',
  output_too_long:
    'The model ran out of room to finish this step, even after a second, shorter attempt, so nothing was saved. Ask for one part at a time.',
  context_too_long:
    'This chat is now longer than the model can read at once, so nothing was saved. Start a new chat to continue.',
  context_size_limit:
    'This request and its selected evidence are too large for one turn. Remove some references or ask about one part at a time.',
  skills_changed:
    'CiteLadder was updated while this request was waiting. Nothing was saved; send it again.',
  model_unavailable:
    'The Agent model is not configured. Set DEFAULT_AGENT_API_KEY, DEFAULT_AGENT_BASE_URL and DEFAULT_AGENT_MODEL, then restart. Nothing was saved.',
  model_changed:
    'The AI model changed while this request was waiting. Nothing was saved; send it again.',
  provider_error:
    'The AI model did not respond after several attempts. Nothing was saved; try again in a moment.',
  cancelled: 'Stopped. Nothing from this turn was saved.',
  interrupted:
    'The page closed before I finished, so this turn stopped. Nothing was saved; send it again.',
  turn_timeout:
    'This turn ran past its time limit, so it stopped. Nothing was saved. Narrow the request and try again.',
  internal_error:
    'Something went wrong on our side while finishing this request. Nothing was saved; try again in a moment.',
  model_refused:
    'The AI model declined to answer this request, so nothing was saved. Rephrase it, or ask about one part at a time.',
};
const GENERIC_RECOVERY =
  'I couldn’t complete this request. Nothing was saved; your messages and existing work are still here. Try again in this chat.';
const WRITE_RECOVERY =
  'This turn stopped before I could finish. An action in a connected app may have run, so check that app before you ask for it again.';
export function recoveryReply(code: string, wrote = false) {
  if (wrote) return WRITE_RECOVERY;
  return RECOVERY[code] ?? GENERIC_RECOVERY;
}
export function touchChat(db: Database, workspaceId: string, chatId: string) {
  const now = new Date();
  return db
    .updateTable('agent_chats')
    .set({ last_activity_at: now, updated_at: now })
    .where('workspace_id', '=', workspaceId)
    .where('id', '=', chatId)
    .returningAll()
    .executeTakeFirstOrThrow();
}
export async function appendRecoveryReply(db: Database, run: Run, code: string) {
  const chat = await touchChat(db, run.workspace_id, run.chat_id);
  const writes = await possibleWrites(db, run);
  await appendMessage(db, chat, {
    role: 'agent',
    replyTo: run.user_message_id,
    content: recoveryReply(code, writes.length > 0),
  });
}
