import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createApp } from '../src/app.ts';
import { createDiscovery } from '../src/projects/discovery.ts';
import { discoveryCreate } from '../src/projects/discovery-inputs.ts';
import { createConnection } from '../src/providers/connections.ts';
import { createConnectionInput } from '../src/providers/inputs.ts';
import { enqueueSyncRun } from '../src/integrations/sync.ts';
import { markProjectDeleted } from '../src/projects/service.ts';
import { providerSettings } from '../src/providers/config.ts';
import { PRODUCT_ROUTES } from '../src/routes/index.ts';
import { auditTestKey } from './audit-fixtures.ts';
import { actionRow, opportunityRow } from './opportunity-fixtures.ts';
import { prompt, promptSet, topic } from './prompt-fixtures.ts';
import { seedProject } from './referral-fixtures.ts';
import { SiteFixtures, type SiteSeed } from './site-health-fixtures.ts';
import { TEST_SESSION_COOKIE, sessionToken, testConfig, testDatabase } from './support.ts';

const config = testConfig();
const db = testDatabase(config);
const fixtures = new SiteFixtures(db);
const app = createApp(config, db);

/**
 * Browser routes that name a resource. Public API (`/v1/…`) routes authorize an
 * API key, and `{provider}`-first routes (OAuth starts and callbacks) name a
 * provider, not a workspace resource.
 */
const ROUTES = PRODUCT_ROUTES.flatMap(({ contract }) => {
  const { path } = contract;
  const first = /\{[a-z_]+\}/u.exec(path);
  if (!path.startsWith('/api/v1/') || !first || first[0] === '{provider}') return [];
  if (path.startsWith('/api/v1/projects/{project_id}')) return [];
  const family = path.slice(0, first.index + first[0].length);
  return [{ method: contract.method.toUpperCase(), path, family }];
});

const now = () => new Date();

async function chat(owner: SiteSeed) {
  const id = randomUUID();
  await db
    .insertInto('agent_chats')
    .values({
      id,
      workspace_id: owner.workspaceId,
      project_id: owner.projectId,
      title: 'Isolation',
      context_refs: {},
      turn_count: 0,
      model: 'claude-haiku-5-5',
      reasoning_effort: 'medium',
      last_activity_at: now(),
      created_at: now(),
      updated_at: now(),
    })
    .execute();
  return id;
}

async function apiKey(owner: SiteSeed) {
  const id = randomUUID();
  await db
    .insertInto('api_keys')
    .values({
      id,
      workspace_id: owner.workspaceId,
      name: 'automation',
      prefix: id.slice(0, 8),
      secret_hmac: Buffer.from(randomUUID()),
      scopes: ['read'],
      project_ids: null,
      created_by_user_id: owner.userId,
      created_at: now(),
      expires_at: null,
      last_used_at: null,
      rejection_logged_at: null,
      revoked_at: null,
      revoke_reason: null,
    })
    .execute();
  return id;
}

/** One connection per OAuth transport and workspace, as the grant constraint allows. */
async function integrationConnection(
  owner: SiteSeed,
  transport: 'google_oauth' | 'microsoft_oauth' = 'google_oauth',
  provider: 'gsc' | 'bing' = 'gsc',
) {
  const grantId = randomUUID();
  await db
    .insertInto('integration_oauth_grants')
    .values({
      id: grantId,
      workspace_id: owner.workspaceId,
      transport,
      access_token_encrypted: 'ciphertext',
      refresh_token_encrypted: 'ciphertext',
      token_expires_at: null,
      token_revision: 1,
      refresh_claim_id: null,
      refresh_claim_expires_at: null,
      granted_scopes: JSON.stringify([]),
      status: 'connected',
      created_at: now(),
      updated_at: now(),
    })
    .execute();
  const id = randomUUID();
  await db
    .insertInto('integration_connections')
    .values({
      id,
      workspace_id: owner.workspaceId,
      grant_id: grantId,
      provider,
      label: `Recorded ${provider}`,
      account_ref: `recorded-${provider}`,
      dataset_capabilities: JSON.stringify({}),
      last_synced_at: null,
      created_at: now(),
      updated_at: now(),
    })
    .execute();
  return id;
}

async function integrationMapping(owner: SiteSeed) {
  const id = randomUUID();
  await db
    .insertInto('integration_property_mappings')
    .values({
      id,
      workspace_id: owner.workspaceId,
      connection_id: await integrationConnection(owner, 'microsoft_oauth', 'bing'),
      provider: 'bing',
      property_ref: 'https://example.test',
      project_id: owner.projectId,
      status: 'active',
      created_at: now(),
      updated_at: now(),
    })
    .execute();
  return id;
}

async function providerConnection(owner: SiteSeed) {
  const connection = await createConnection(
    db,
    owner.workspaceId,
    owner.userId,
    createConnectionInput.parse({
      transport_provider: 'openai',
      api_key: 'test-key',
      routes: [{ logical_engine: 'chatgpt' }],
    }),
    auditTestKey,
    providerSettings({}),
  );
  return connection.id;
}

const FACTORIES: Record<string, (owner: SiteSeed) => Promise<string>> = {
  '/api/v1/actions/{action_id}': async (owner) => {
    const row = actionRow(
      { workspace_id: owner.workspaceId, project_id: owner.projectId },
      { group_key: 'isolation', target_kind: 'page', target_label: 'Isolation' },
    );
    await db.insertInto('actions').values(row).execute();
    return row.id;
  },
  '/api/v1/agent/chats/{chat_id}': chat,
  '/api/v1/agent/connectors/workspaces/{workspace_id}': async (owner) => owner.workspaceId,
  '/api/v1/api-keys/{key_id}': apiKey,
  '/api/v1/audits/{audit_id}': (owner) => fixtures.audit(owner),
  '/api/v1/brand-discoveries/{discovery_id}': async (owner) =>
    (
      await createDiscovery(
        db,
        owner.workspaceId,
        discoveryCreate.parse({
          brand_name: 'Acme',
          website_url: 'acme.com',
          primary_market: 'US',
        }),
        randomUUID(),
      )
    ).id,
  '/api/v1/executions/{execution_id}': async (owner) =>
    (await fixtures.execution(owner, { auditId: await fixtures.audit(owner) })).taskId,
  '/api/v1/integrations/{connection_id}': (owner) => integrationConnection(owner),
  '/api/v1/integrations/mappings/{mapping_id}': integrationMapping,
  '/api/v1/integrations/workspaces/{workspace_id}': async (owner) => owner.workspaceId,
  '/api/v1/opportunities/{opportunity_id}': async (owner) => {
    const row = opportunityRow(
      { workspace_id: owner.workspaceId, project_id: owner.projectId },
      {
        rule_id: 'brand_absent_high_value_prompt',
        opportunity_type: 'visibility',
        severity: 'high',
        target_key: 'isolation',
        evidence: JSON.stringify({ prompt_text: 'best crm for small teams' }),
      },
    );
    await db.insertInto('opportunities').values(row).execute();
    return row.id;
  },
  '/api/v1/prompt-sets/{prompt_set_id}': (owner) => promptSet(db, owner.projectId),
  '/api/v1/prompts/{prompt_id}': async (owner) =>
    prompt(db, await promptSet(db, owner.projectId), 'Which tool suits isolation?'),
  '/api/v1/provider-connections/{connection_id}': providerConnection,
  '/api/v1/site-crawls/{crawl_id}': async (owner) => owner.crawlId,
  '/api/v1/topics/{topic_id}': (owner) => topic(db, owner.projectId, 'Isolation'),
  '/api/v1/workspaces/{workspace_id}': async (owner) => owner.workspaceId,
};

const revision = { base_revision_id: randomUUID() };
const promptBody = { text: 'Which tool suits isolation?', cohort: 'core' };
const BODIES: Record<string, unknown> = {
  'POST /api/v1/agent/chats/{chat_id}/messages': {
    message: 'Hello',
    mentions: [],
    attachments: [{ kind: 'pasted_text', text: 'Pasted' }],
  },
  'POST /api/v1/agent/chats/{chat_id}/outputs/{output_id}/revisions': {
    ...revision,
    title: 'Draft',
    body: 'Body',
  },
  'POST /api/v1/agent/chats/{chat_id}/outputs/{output_id}/target': { decision: 'keep' },
  'POST /api/v1/agent/chats/{chat_id}/outputs/{output_id}/suggestions/{suggestion_id}/apply':
    revision,
  'POST /api/v1/agent/chats/{chat_id}/outputs/{output_id}/suggestions/{suggestion_id}/dismiss':
    revision,
  'POST /api/v1/agent/chats/{chat_id}/outputs/{output_id}/suggestions/{suggestion_id}/revert':
    revision,
  'POST /api/v1/agent/chats/{chat_id}/outputs/{output_id}/suggestions/apply-all': revision,
  'POST /api/v1/agent/chats/{chat_id}/outputs/{output_id}/suggestions/dismiss-all': revision,
  'POST /api/v1/brand-discoveries/{discovery_id}/complete': {
    profile: { category: 'Analytics consultancy' },
    domains: ['acme.com'],
  },
  'PATCH /api/v1/actions/{action_id}': { status: 'dismissed' },
  'POST /api/v1/actions/{action_id}/declaration': {
    declared_implemented_at: new Date().toISOString(),
  },
  'POST /api/v1/prompt-sets/{prompt_set_id}/prompts': promptBody,
  'POST /api/v1/prompt-sets/{prompt_set_id}/prompts/bulk-status': {
    prompt_ids: [randomUUID()],
    status: 'archived',
  },
  'POST /api/v1/prompt-sets/{prompt_set_id}/import': { prompts: [promptBody] },
  'POST /api/v1/projects/{project_id}/prompts/check': { prompts: [{ text: 'Acme shoes' }] },
  'POST /api/v1/prompt-sets/{prompt_set_id}/candidates/review': {
    accept_ids: [randomUUID()],
    reject_ids: [],
  },
  'POST /api/v1/site-crawls/{crawl_id}/issues/{group_id}/meta-suggestions': { kind: 'all' },
  'POST /api/v1/integrations/{connection_id}/mappings': {
    provider: 'gsc',
    property_ref: 'https://example.test',
    project_id: randomUUID(),
  },
};

let owner: SiteSeed;
let stranger: string;
const resources = new Map<string, string>();

beforeAll(async () => {
  owner = await fixtures.crawl();
  for (const family of new Set(ROUTES.map((route) => route.family))) {
    const factory = FACTORIES[family];
    if (factory) resources.set(family, await factory(owner));
  }
  const member = await fixtures.user();
  await fixtures.ownedWorkspace(member);
  stranger = `${TEST_SESSION_COOKIE}=${await sessionToken({ sub: member, ver: 0 })}`;
});

afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

it('has a resource factory for every registered route family outside a project path', () => {
  const families = [...new Set(ROUTES.map((route) => route.family))];
  expect(families.filter((family) => !FACTORIES[family])).toEqual([]);
  expect(families).toContain('/api/v1/api-keys/{key_id}');
});

it('serves each family resource to its own workspace, so the stranger 404s are not missing rows', async () => {
  const session = `${TEST_SESSION_COOKIE}=${await sessionToken({ sub: owner.userId, ver: 0 })}`;
  // Every read that names only the family's resource, nothing nested.
  const reads = ROUTES.filter(
    ({ method, path, family }) => method === 'GET' && !path.includes('{', family.length),
  );
  const answers = [];
  for (const { path, family } of reads) {
    const concrete = path.replace(family.slice(family.lastIndexOf('{')), resources.get(family)!);
    const response = await app.request(concrete, {
      headers: { cookie: session, 'x-workspace-id': owner.workspaceId },
    });
    answers.push([path, response.status]);
  }
  expect(answers).toEqual(reads.map(({ path }) => [path, 200]));
  const enablement = await app.request(
    `/api/v1/agent/connectors/workspaces/${owner.workspaceId}/notion/enablement`,
    { method: 'PUT', headers: { cookie: session } },
  );
  expect(enablement.status).toBe(204);
});

it('hides every other-workspace resource from a stranger on every registered route, and changes nothing', async () => {
  const answers = [];
  for (const { method, path, family } of ROUTES) {
    const concrete = path
      .replace(family.slice(family.lastIndexOf('{')), resources.get(family) ?? 'missing-factory')
      .replace('{provider}', 'google')
      .replace('{index}', '0')
      .replace('{connector_id}', 'notion')
      .replaceAll(/\{[a-z_]+\}/gu, () => randomUUID());
    const write = method !== 'GET' && method !== 'DELETE';
    const response = await app.request(concrete, {
      method,
      headers: {
        cookie: stranger,
        'idempotency-key': randomUUID(),
        ...(write ? { 'content-type': 'application/json' } : {}),
      },
      ...(write ? { body: JSON.stringify(BODIES[`${method} ${path}`] ?? {}) } : {}),
    });
    answers.push([method, path, response.status]);
  }
  expect(answers).toEqual(ROUTES.map(({ method, path }) => [method, path, 404]));

  const key = await db
    .selectFrom('api_keys')
    .select('revoked_at')
    .where('id', '=', resources.get('/api/v1/api-keys/{key_id}')!)
    .executeTakeFirstOrThrow();
  const chats = await db
    .selectFrom('agent_chats')
    .select('id')
    .where('id', '=', resources.get('/api/v1/agent/chats/{chat_id}')!)
    .execute();
  const sets = await db
    .selectFrom('prompt_sets')
    .select('id')
    .where('id', '=', resources.get('/api/v1/prompt-sets/{prompt_set_id}')!)
    .execute();
  const members = await db
    .selectFrom('workspace_members')
    .select('user_id')
    .where('workspace_id', '=', owner.workspaceId)
    .execute();
  expect({
    revoked: key.revoked_at,
    chats: chats.length,
    sets: sets.length,
    members: members.map((row) => row.user_id),
  }).toEqual({ revoked: null, chats: 1, sets: 1, members: [owner.userId] });
});

const WORKSPACE_OWNED = new Set([
  '/api/v1/agent/connectors/workspaces/{workspace_id}',
  '/api/v1/api-keys/{key_id}',
  '/api/v1/integrations/{connection_id}',
  '/api/v1/integrations/workspaces/{workspace_id}',
  '/api/v1/mcp/connections/{grant_id}',
  '/api/v1/provider-connections/{connection_id}',
  '/api/v1/workspaces/{workspace_id}',
]);

const OTHER_IDS = new Set(['connector_id', 'grant_id', 'invitation_id', 'member_id']);

async function deletedProjectRequests() {
  const session = `${TEST_SESSION_COOKIE}=${await sessionToken({ sub: owner.userId, ver: 0 })}`;
  const other = await fixtures.tenant();
  const live = await seedProject(db, owner.workspaceId);
  await db
    .updateTable('brand_discoveries')
    .set({ project_id: owner.projectId })
    .where('id', '=', resources.get('/api/v1/brand-discoveries/{discovery_id}')!)
    .execute();
  const browser = { cookie: session, 'x-workspace-id': owner.workspaceId };
  const deleted = owner.projectId;
  const inProject = (path: string) => path.replace('{project_id}', deleted);
  const unknown: string[] = [];
  const filled = (path: string) => path.replaceAll(/\{[a-z_]+\}/gu, () => randomUUID());
  const records = ROUTES.filter(({ family }) => !WORKSPACE_OWNED.has(family)).flatMap(
    ({ method, path, family }) => {
      const record = path.replace(/\{[a-z_]+\}/u, resources.get(family)!);
      return [
        '',
        `?project_id=${randomUUID()}`,
        `?project_id=${live}`,
        `?project_id=${other.projectId}`,
        `?project_id=${live}&project_id=${deleted}&chat_id=${randomUUID()}`,
      ].map((query) => ({ method, path: filled(record) + query, headers: browser }));
    },
  );
  const mapping = await db
    .selectFrom('integration_property_mappings')
    .selectAll()
    .where('id', '=', resources.get('/api/v1/integrations/mappings/{mapping_id}')!)
    .executeTakeFirstOrThrow();
  const { sync_run_id: syncRun } = await enqueueSyncRun(db, {
    workspaceId: owner.workspaceId,
    connectionId: mapping.connection_id,
    mappingId: mapping.id,
  });
  const PROJECT_IDS: Record<string, string> = { mapping_id: mapping.id, sync_run_id: syncRun };
  const beside = ROUTES.filter(({ family }) => WORKSPACE_OWNED.has(family)).flatMap(
    ({ method, path, family }) => {
      const names = [...path.slice(family.length).matchAll(/\{([a-z_]+)\}/gu)].map(
        ([, name]) => name!,
      );
      const { query } = PRODUCT_ROUTES.find(
        ({ contract }) => contract.path === path && contract.method.toUpperCase() === method,
      )!.params;
      const named = [...names, ...Object.keys(query)].filter((name) => name.endsWith('_id'));
      unknown.push(...named.filter((name) => !(name in PROJECT_IDS) && !OTHER_IDS.has(name)));
      const parent = family.startsWith('/api/v1/integrations/{')
        ? mapping.connection_id
        : resources.get(family)!;
      return named
        .filter((name) => name in PROJECT_IDS)
        .map((name) => ({
          method,
          path: `${filled(
            path.replace(/\{[a-z_]+\}/u, parent).replace(`{${name}}`, PROJECT_IDS[name]!),
          )}?project_id=${live}${name in query ? `&${name}=${PROJECT_IDS[name]}` : ''}`,
          headers: browser,
        }));
    },
  );
  const lists = PRODUCT_ROUTES.filter(
    ({ contract, params }) => !contract.path.includes('{') && 'project_id' in params.query,
  ).flatMap(({ contract }) =>
    [[deleted], [live, deleted], [deleted, live], [other.projectId, deleted]].map((ids) => ({
      method: contract.method.toUpperCase(),
      path: `${contract.path}?${ids.map((id) => `project_id=${id}`).join('&')}`,
      headers: browser,
    })),
  );
  const issued = await app.request('/api/v1/api-keys', {
    method: 'POST',
    headers: { ...browser, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Deleted project', scopes: ['read'] }),
  });
  const { secret } = (await issued.json()) as { secret: string };
  const nested = PRODUCT_ROUTES.flatMap(({ contract, publicContract }) =>
    publicContract ? [contract, publicContract] : [contract],
  )
    .filter(
      ({ path, method }) =>
        path.startsWith('/api/v1/projects/{project_id}') ||
        (path.startsWith('/v1/projects/{project_id}') && method === 'get'),
    )
    .map(({ method, path }) => ({
      method: method.toUpperCase(),
      path: `${filled(inProject(path))}?project_id=${live}`,
      headers: path.startsWith('/v1/') ? { authorization: `Bearer ${secret}` } : browser,
    }));
  await markProjectDeleted(db, { workspaceId: owner.workspaceId, projectId: deleted }, new Date());
  return {
    records,
    lists,
    nested,
    beside,
    unknown,
    live: { path: `/api/v1/prompt-sets?project_id=${live}`, headers: browser },
  };
}

describe('a deleted project', () => {
  let requests: Awaited<ReturnType<typeof deletedProjectRequests>>;
  beforeAll(async () => {
    requests = await deletedProjectRequests();
  });

  it('names every id that sits beside a record of the workspace', () => {
    expect(requests.unknown).toEqual([]);
  });

  it.each([
    ['records', 10],
    ['lists', 10],
    ['nested', 10],
    ['beside', 2],
  ] as const)(
    'is not found through any of its %s routes, whatever other ids the request carries',
    async (group, fewest) => {
      const pending = [...requests[group]];
      expect(pending.length).toBeGreaterThan(fewest);
      const served: unknown[] = [];
      const send = async () => {
        for (let next = pending.pop(); next; next = pending.pop()) {
          const { method, path, headers } = next;
          const { status } = await app.request(path, {
            method,
            headers: {
              'content-type': 'application/json',
              'idempotency-key': randomUUID(),
              ...headers,
            },
            ...(method === 'GET' ? {} : { body: '{}' }),
          });
          if (status !== 404) served.push([method, path, status]);
        }
      };
      await Promise.all(Array.from({ length: 6 }, send));
      expect(served).toEqual([]);
      const { path, headers } = requests.live;
      expect((await app.request(path, { headers })).status).toBe(200);
    },
  );
});
