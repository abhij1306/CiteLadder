import { randomUUID } from 'node:crypto';
import { afterAll, expect, it } from 'vitest';
import { createApp } from '../src/app.ts';
import { authorize } from '../src/agent/access.ts';
import { searchBusinessContext } from '../src/mcp/data.ts';
import { markProjectDeleted } from '../src/projects/service.ts';
import { actionFixture, type ActionSeed } from './action-support.ts';
import { topic } from './prompt-fixtures.ts';
import { sessionToken, testConfig, testDatabase, TEST_SESSION_COOKIE } from './support.ts';

const config = testConfig();
const db = testDatabase(config);
const app = createApp(config, db);
const clientId = randomUUID();
let seed: ActionSeed;

afterAll(async () => {
  await db.deleteFrom('workspaces').where('id', '=', seed.workspace_id).execute();
  await db.deleteFrom('users').where('id', '=', seed.user_id).execute();
  await db.deleteFrom('mcp_oauth_clients').where('client_id', '=', clientId).execute();
  await db.destroy();
});

async function call(path: string, body?: object) {
  const response = await app.request(`/api/v1${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      cookie: `${TEST_SESSION_COOKIE}=${await sessionToken({ sub: seed.user_id, ver: 0 })}`,
      'x-workspace-id': seed.workspace_id,
      ...(body ? { 'content-type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: response.status, text: await response.text() };
}

async function assistant() {
  const now = new Date();
  const principal = {
    userId: seed.user_id,
    grantId: randomUUID(),
    workspaceIds: [seed.workspace_id],
    tokenHash: randomUUID(),
  };
  await db
    .insertInto('mcp_oauth_clients')
    .values({
      id: randomUUID(),
      client_id: clientId,
      client_metadata: JSON.stringify({ client_name: 'test' }),
      client_secret_encrypted: '',
      created_at: now,
    })
    .execute();
  await db
    .insertInto('mcp_oauth_grants')
    .values({
      id: principal.grantId,
      client_id: clientId,
      user_id: seed.user_id,
      workspace_ids: JSON.stringify(principal.workspaceIds),
      scopes: JSON.stringify(['citeladder:read']),
      resource: 'https://protocol.example.test/mcp',
      access_token_hash: principal.tokenHash,
      refresh_token_hash: randomUUID(),
      access_expires_at: new Date(now.getTime() + 3_600_000),
      refresh_expires_at: new Date(now.getTime() + 7_200_000),
      revoked_at: null,
      created_at: now,
      updated_at: now,
    })
    .execute();
  return async () => {
    const found = await searchBusinessContext(
      db,
      principal,
      'crm',
      null,
      20,
      'https://app.example.test',
    );
    return [...new Set(found.results.map((row) => /^citeladder:\/\/(\w+)/u.exec(row.id!)?.[1]))];
  };
}

it('serves a project’s records by id, in lists and to assistants until its deletion is requested', async () => {
  seed = await actionFixture<ActionSeed>('seed');
  const actionId = seed.actions.site_link_near_orphan!;
  const now = new Date();
  const chat = { id: randomUUID() };
  await db
    .insertInto('agent_chats')
    .values({
      ...chat,
      workspace_id: seed.workspace_id,
      project_id: seed.project_id,
      title: 'Launch plan',
      context_refs: '{}',
      turn_count: 0,
      model: 'claude-haiku-5-5',
      reasoning_effort: 'medium',
      last_activity_at: now,
      created_at: now,
      updated_at: now,
    })
    .execute();
  const set = await db
    .selectFrom('prompt_sets')
    .select('id')
    .where('project_id', '=', seed.project_id)
    .executeTakeFirstOrThrow();
  const execution = await db
    .selectFrom('audit_tasks')
    .select('id')
    .where('audit_id', '=', seed.audit_id)
    .executeTakeFirstOrThrow();
  const topicId = await topic(db, seed.project_id, 'Pricing');
  const search = await assistant();
  const records = [
    `/actions/${actionId}`,
    `/actions/${actionId}/urls`,
    `/opportunities/${seed.members.site_link_near_orphan}`,
    `/agent/chats/${chat.id}`,
    `/prompt-sets/${set.id}`,
    `/audits/${seed.audit_id}`,
    `/audits/${seed.audit_id}/executions`,
    `/executions/${execution.id}`,
    `/site-crawls/${seed.crawl_id}`,
    `/site-crawls/${seed.crawl_id}/pages`,
  ];
  const lists = ['/prompt-sets', '/audits', '/site-crawls'];
  const statuses = async (paths: string[]) =>
    Object.fromEntries(
      await Promise.all(paths.map(async (path) => [path, (await call(path)).status] as const)),
    );
  const listing = () =>
    Promise.all(lists.map(async (path) => (await call(path)).text.includes(seed.project_id)));
  const all = (paths: string[], status: number) =>
    Object.fromEntries(paths.map((path) => [path, status]));
  const named = lists.map((path) => `${path}?project_id=${seed.project_id}`);

  expect(await statuses([...records, ...named])).toEqual(all([...records, ...named], 200));
  expect(await listing()).toEqual([true, true, true]);
  expect(await search()).toEqual(['action', 'prompt']);
  const member = {
    userId: seed.user_id,
    workspaceId: seed.workspace_id,
    projectId: seed.project_id,
  };
  await authorize(db, member);

  await markProjectDeleted(
    db,
    { workspaceId: seed.workspace_id, projectId: seed.project_id },
    new Date(),
  );

  expect(await statuses([...records, ...named])).toEqual(all([...records, ...named], 404));
  expect(await listing()).toEqual([false, false, false]);
  expect(await search()).toEqual([]);
  await expect(authorize(db, member)).rejects.toMatchObject({ status: 404 });
  const topicChange = await app.request(`/api/v1/topics/${topicId}`, {
    method: 'DELETE',
    headers: {
      cookie: `${TEST_SESSION_COOKIE}=${await sessionToken({ sub: seed.user_id, ver: 0 })}`,
      'x-workspace-id': seed.workspace_id,
    },
  });
  expect(topicChange.status).toBe(404);
  const started = await Promise.all([
    call('/prompt-sets', { project_id: seed.project_id, name: 'New set' }),
    call('/site-crawls', { project_id: seed.project_id }),
    call('/audits', {
      project_id: seed.project_id,
      prompt_ids: [seed.prompt0_id],
      engines: ['chatgpt'],
    }),
    call(`/actions/${actionId}/declaration`, { url: 'https://acme.test/a' }),
  ]);
  expect(started.map(({ status }) => status)).toEqual([404, 404, 404, 404]);
});
