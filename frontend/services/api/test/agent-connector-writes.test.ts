import { afterAll, describe, expect, it, vi } from 'vitest';
import { approvedResult } from '../src/agent/connector-proposals.ts';
import { TurnConnectors } from '../src/agent/connector-tools.ts';
import type { Scope } from '../src/agent/contracts.ts';
import { recoveryReply } from '../src/agent/messages.ts';
import { agentConnectors } from '../src/config/agent-connectors.ts';
import { allowTool } from '../src/connectors/allows.ts';
import { setConnectorEnabled } from '../src/connectors/grants.ts';
import { completeSignIn, startSignIn } from '../src/connectors/sign-in.ts';
import { AgentFixtures, reply, scripted, toolUse } from './agent-support.ts';
import { NotionServer } from './connector-fixtures.ts';
import { testDatabase } from './support.ts';

const WRITE = 'notion__notion-create-pages';
const db = testDatabase();
const fixtures = new AgentFixtures(db);
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

async function connected() {
  const scope = await fixtures.scope();
  const server = new NotionServer();
  const io = server.fetch;
  await setConnectorEnabled(db, { ...scope, connectorId: 'notion', enabled: true });
  const started = await startSignIn(db, { ...scope, connectorId: 'notion', returnTo: null, io });
  await completeSignIn(db, {
    ...server.authorize(started.url),
    nonce: started.nonce,
    signedInUserId: scope.userId,
    io,
  });
  await allowTool(db, { ...scope, connectorId: 'notion', tool: 'notion-create-pages' });
  return { scope, server };
}

const status = (code: number) => () => new Response(null, { status: code });
const answer = (body: unknown) => () => Response.json(body);
const failing = (error: Error) => () => {
  throw error;
};
const rpcError = (code: number) =>
  answer({ jsonrpc: '2.0', id: 2, error: { code, message: 'rejected' } });

describe('connector writes', () => {
  it.each([
    ['never answers', () => new Promise<Response>(() => {}), 'it may have run'],
    ['disconnects', failing(new TypeError('terminated')), 'it may have run'],
    ['answers 408', status(408), 'it may have run'],
    ['answers 503', status(503), 'it may have run'],
    ['answers with a page', () => new Response('<html></html>'), 'it may have run'],
    ['answers with nothing', () => new Response(null), 'it may have run'],
    ['reports an internal error', rpcError(-32603), 'it may have run'],
    ['refuses the inputs', rpcError(-32602), 'it did not run'],
    ['answers 400', status(400), 'it did not complete'],
    ['answers 403', status(403), 'it did not complete'],
    ['answers 429', status(429), 'it did not complete'],
    [
      'cannot be reached',
      failing(
        new TypeError('fetch failed', {
          cause: Object.assign(new Error(), { code: 'ECONNREFUSED' }),
        }),
      ),
      'it did not complete',
    ],
  ])('says what is known of an approved write when the app %s', async (_, answerTool, known) => {
    const { scope, server } = await connected();
    const turn = await TurnConnectors.open(db, { scope, io: server.fetch, approved: true });
    server.answerTool = answerTool;
    const { request_timeout_ms: wait } = agentConnectors;
    agentConnectors.request_timeout_ms = 200;
    try {
      const outcome = await turn.call(
        WRITE,
        { pages: [] },
        { signal: new AbortController().signal, maxChars: 1000 },
      );
      const told = approvedResult('Notion: Create pages', outcome);
      expect(told).toContain(`"Notion: Create pages": ${known} (`);
      expect(told.includes('check the app first, and do not call or propose it again')).toBe(
        known === 'it may have run',
      );
    } finally {
      agentConnectors.request_timeout_ms = wait;
    }
    expect(server.calls.filter((call) => call.body.includes('"tools/call"'))).toHaveLength(1);
  });

  it.each([
    ['may have run', () => new Promise<Response>(() => {}), true],
    ['was refused', status(403), false],
  ])(
    'tells the person and the next turn about a write that %s when the turn stopped',
    async (_, answerTool, wrote) => {
      const { scope, server } = await connected();
      server.answerTool = answerTool;
      const io = {
        connectors: (database: typeof db, input: { scope: Scope; off: readonly string[] }) =>
          TurnConnectors.open(database, { ...input, io: server.fetch }),
      };
      const { run, lease } = await fixtures.claimed(scope);
      const page = new AbortController();
      const steps = scripted([[toolUse(WRITE, { pages: [] })], reply('Done.')], async (request) => {
        if (request.messages.length > 1) page.abort();
      });
      const running = fixtures.runtime(scope, steps, io).execute(lease, page.signal);
      if (wrote) {
        await vi.waitFor(() =>
          expect(server.calls.some((call) => call.body.includes('"tools/call"'))).toBe(true),
        );
        page.abort();
      }
      await running;
      await fixtures.runtime(scope, scripted([]), io).fail(lease, 'interrupted');
      const { content } = await db
        .selectFrom('agent_messages')
        .select('content')
        .where('chat_id', '=', run.chat_id)
        .where('role', '=', 'agent')
        .executeTakeFirstOrThrow();
      expect(content).toBe(recoveryReply('interrupted', wrote));
      expect(content.includes('may have run')).toBe(wrote);

      const news: boolean[] = [];
      for (const _turn of ['told', 'already told']) {
        const next = await fixtures.claimed(scope, { chatId: run.chat_id });
        const model = scripted([reply('Please check Notion.')], async (request) => {
          const opening = JSON.stringify(request.messages.at(-1)?.content);
          news.push(opening.includes('do not call or propose it again'));
        });
        await fixtures.runtime(scope, model, io).execute(next.lease);
      }
      expect(news).toEqual([wrote, false]);
    },
  );
});
