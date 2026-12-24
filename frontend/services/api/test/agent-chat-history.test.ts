import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { afterAll, describe, expect, it } from 'vitest';
import { getChat, turnRequest } from '../src/agent/messages.ts';
import { searchChats } from '../src/agent/reads.ts';
import { chatTranscripts } from '../src/agent/transcript.ts';
import { subjectXactLock } from '../src/db/advisory-lock.ts';
import { AgentFixtures, agentPolicy, reply, scripted } from './agent-support.ts';
import { testDatabase } from './support.ts';

describe('what a turn reads back from its chat', () => {
  const db = testDatabase();
  const fixtures = new AgentFixtures(db);
  afterAll(async () => {
    await fixtures.cleanup();
    await db.destroy();
  });

  it('collects the ids written in every message and attachment of the chat', async () => {
    const scope = await fixtures.scope();
    const ids = Array.from({ length: 3 }, () => randomUUID());
    const first = await fixtures.claimed(scope, { message: `See ${ids[0]?.toUpperCase()}.` });
    await fixtures.runtime(scope, scripted([reply()])).execute(first.lease);
    const { run } = await fixtures.claimed(scope, { chatId: first.run.chat_id, message: 'Next' });
    await db
      .updateTable('agent_messages')
      .set({
        attachments: JSON.stringify([
          { kind: 'pasted_text', text: `Rows\n${ids[1]}\n"${ids[2]}"` },
        ]),
      })
      .where('id', '=', first.run.user_message_id)
      .execute();
    const found = await turnRequest(db, await getChat(db, scope, run.chat_id), run.user_message_id);
    expect(found.request).toEqual({ text: 'Next', attachments: [] });
    expect(found.written.toSorted()).toEqual(ids.toSorted());
  });

  it('reads the newest turns of a very long chat and counts the ones it left out', async () => {
    const scope = await fixtures.scope();
    const first = await fixtures.claimed(scope, { message: 'Turn 1' });
    await fixtures.runtime(scope, scripted([reply()])).execute(first.lease);
    for (const message of ['Turn 2', 'Turn 3']) {
      const next = await fixtures.claimed(scope, { chatId: first.run.chat_id, message }); // NOSONAR
      await fixtures.runtime(scope, scripted([reply()])).execute(next.lease); // NOSONAR
    }
    await db
      .updateTable('agent_run_transcripts')
      .set({
        messages: sql`jsonb_build_array(jsonb_build_object('role', 'user', 'content',
          jsonb_build_array(jsonb_build_object('type', 'text', 'text', repeat('x', ${Math.ceil(agentPolicy.transcript_read_max_bytes / 2)}::int)))))`,
      })
      .where('chat_id', '=', first.run.chat_id)
      .execute();
    const { transcripts, older } = await chatTranscripts(db, scope, first.run.chat_id);
    expect(transcripts.map(({ runId }) => runId)).not.toContain(first.run.id);
    expect([transcripts.length, older]).toEqual([2, 1]);
  });
});

describe('how much one chat holds and one search reads', () => {
  const db = testDatabase();
  const fixtures = new AgentFixtures(db);
  afterAll(async () => {
    await fixtures.cleanup();
    await db.destroy();
  });

  async function filledChat(chars: number) {
    const scope = await fixtures.scope();
    const { lease, run } = await fixtures.claimed(scope, { message: 'Turn 1' });
    await fixtures.runtime(scope, scripted([reply()])).execute(lease);
    await db
      .updateTable('agent_messages')
      .set({ content: sql`repeat('a', ${chars}::int)` })
      .where('id', '=', run.user_message_id)
      .execute();
    return { scope, chatId: run.chat_id };
  }

  it('takes no further turn once the chat is full, and still takes one below that', async () => {
    const full = await filledChat(agentPolicy.chat_text_max_chars);
    await expect(
      fixtures.claimed(full.scope, { chatId: full.chatId, message: 'Next' }),
    ).rejects.toMatchObject({ code: 'agent_chat_full' });
    const roomy = await filledChat(agentPolicy.chat_text_max_chars - 10_000);
    const next = await fixtures.claimed(roomy.scope, { chatId: roomy.chatId, message: 'Next' });
    expect(next.run.chat_id).toBe(roomy.chatId);
  });

  it('stops a slow search with a clear answer and finds the chat when it has time', async () => {
    const { scope, chatId } = await filledChat(agentPolicy.chat_text_max_chars);
    const found = await searchChats(db, scope, { query: 'aaaa', timeoutMs: 20_000 });
    expect(found.items.map((chat) => chat.id)).toEqual([chatId]);
    await expect(
      searchChats(db, scope, { query: `${'a'.repeat(100)}b`, timeoutMs: 1 }),
    ).rejects.toMatchObject({ status: 422, code: 'agent_search_slow' });
  });

  it('refuses a search while the workspace already runs as many as it may', async () => {
    const { scope, chatId } = await filledChat(100);
    await db.transaction().execute(async (trx) => {
      for (let slot = 0; slot < agentPolicy.history_search_slots; slot++)
        await subjectXactLock(trx, `agent-history-search:${scope.workspaceId}:${slot}`); // NOSONAR
      await expect(searchChats(db, scope, { query: 'aaaa' })).rejects.toMatchObject({
        status: 429,
        code: 'agent_search_busy',
      });
    });
    const after = await searchChats(db, scope, { query: 'aaaa' });
    expect(after.items.map((chat) => chat.id)).toEqual([chatId]);
  });
});
