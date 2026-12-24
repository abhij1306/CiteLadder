import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { testDatabase } from './support.ts';
import { AgentFixtures } from './agent-support.ts';
import { RecordedServer } from './connector-fixtures.ts';
import linear from './fixtures/connectors/linear-mcp.json' with { type: 'json' };
import atlassian from './fixtures/connectors/atlassian-mcp.json' with { type: 'json' };
import wordpress from './fixtures/connectors/wordpress-mcp.json' with { type: 'json' };
import webflow from './fixtures/connectors/webflow-mcp.json' with { type: 'json' };
import slack from './fixtures/connectors/slack-mcp.json' with { type: 'json' };
import googledocs from './fixtures/connectors/googledocs-mcp.json' with { type: 'json' };
import { TurnConnectors } from '../src/agent/connector-tools.ts';
import {
  disconnectConnector,
  listConnectors,
  setConnectorEnabled,
} from '../src/connectors/grants.ts';
import { completeSignIn, startSignIn } from '../src/connectors/sign-in.ts';
import { grantToken } from '../src/connectors/tokens.ts';

const atlassianScope =
  'read:me read:account offline_access read:jira:agent-interface search:jira:agent-interface write:jira:agent-interface read:confluence:agent-interface search:confluence:agent-interface write:confluence:agent-interface';

const read = (tool: string, input: Record<string, string> = {}) => ({ tool, input });

const vendors = [
  {
    id: 'linear',
    recorded: linear,
    scope: 'read write',
    tools: ['linear__list_issues', 'linear__get_issue', 'linear__create_issue'],
    counts: { read_tools: 2, write_tools: 1 },
    read: read('linear__list_issues', { query: 'pricing' }),
    text: 'ENG-214 Publish the pricing comparison (In Progress)',
  },
  {
    id: 'atlassian',
    recorded: atlassian,
    scope: atlassianScope,
    tools: [
      'atlassian__searchJiraIssuesUsingJql',
      'atlassian__getConfluencePage',
      'atlassian__createJiraIssue',
    ],
    counts: { read_tools: 2, write_tools: 1 },
    read: read('atlassian__searchJiraIssuesUsingJql', { jql: 'project = SEO' }),
    text: 'SEO-42 Add FAQ schema to the pricing page (To Do)',
  },
  {
    id: 'wordpress',
    recorded: wordpress,
    scope: 'auth',
    tools: [
      'wordpress__wpcom-user-sites',
      'wordpress__wpcom-mcp-content-authoring',
      'wordpress__wpcom-jetpack-stats-overview',
    ],
    counts: { read_tools: 2, write_tools: 1 },
    read: read('wordpress__wpcom-user-sites'),
    text: 'example.wordpress.com (Example Blog)',
  },
  {
    id: 'webflow',
    recorded: webflow,
    scope: undefined,
    tools: ['webflow__sites_list', 'webflow__data_cms_tool'],
    counts: { read_tools: 1, write_tools: 1 },
    read: read('webflow__sites_list'),
    text: 'Marketing site (site 64a1)',
  },
];

describe('Agent connector vendors against recorded servers', () => {
  const db = testDatabase();
  const fixtures = new AgentFixtures(db);
  const clientIds = [
    ...vendors.map((vendor) => vendor.recorded.registration.client_id),
    slack.registration.client_id,
    googledocs.registration.client_id,
  ];
  const dropClients = async () => {
    const recorded = db
      .selectFrom('agent_connector_clients')
      .select('id')
      .where('client_id', 'in', clientIds);
    await db.deleteFrom('agent_connector_grants').where('client_ref', 'in', recorded).execute();
    await db.deleteFrom('agent_connector_clients').where('client_id', 'in', clientIds).execute();
  };
  beforeAll(dropClients);
  afterAll(async () => {
    await fixtures.cleanup();
    await dropClients();
    await db.destroy();
  });

  it.each(vendors)(
    'signs a member in to $id with its scopes, lists its allowed tools, reads and revokes',
    async ({ id, recorded, scope, tools, counts, read, text }) => {
      const member = await fixtures.scope();
      const server = new RecordedServer(recorded);
      await setConnectorEnabled(db, { ...member, connectorId: id, enabled: true });
      const started = await startSignIn(db, {
        ...member,
        connectorId: id,
        returnTo: null,
        io: server.fetch,
      });
      const authorize = new URL(started.url);
      expect(authorize.origin + authorize.pathname).toBe(
        recorded.authorization_server.authorization_endpoint,
      );
      expect(authorize.searchParams.get('client_id')).toBe(recorded.registration.client_id);
      expect(authorize.searchParams.get('resource')).toBe(recorded.protected_resource.resource);
      expect(authorize.searchParams.get('scope')).toBe(scope ?? null);
      expect(server.registrations.map((body) => body.scope)).toEqual([scope]);
      await completeSignIn(db, {
        ...server.authorize(started.url),
        signedInUserId: member.userId,
        nonce: started.nonce,
        io: server.fetch,
      });
      expect(
        (await listConnectors(db, member)).find((entry) => entry.id === id)?.connection,
      ).toMatchObject({
        status: 'connected',
        ...counts,
      });
      const turn = await TurnConnectors.open(db, { scope: member, io: server.fetch });
      expect(turn.definitions().map((tool) => tool.name)).toEqual(tools);
      const outcome = await turn.call(read.tool, read.input, {
        signal: AbortSignal.timeout(5000),
        maxChars: 4000,
      });
      await turn.close();
      expect(outcome).toMatchObject({ status: 'completed', text });
      await disconnectConnector(db, { ...member, connectorId: id, io: server.fetch });
      expect(server.revoked).toEqual(['refresh-1', 'access-1']);
    },
  );

  it("signs a member in to Slack with the app's own client and a user token, and refreshes with a rotated secret", async () => {
    const member = await fixtures.scope();
    const server = new RecordedServer(slack);
    await setConnectorEnabled(db, { ...member, connectorId: 'slack', enabled: true });
    const signIn = () =>
      startSignIn(db, { ...member, connectorId: 'slack', returnTo: null, io: server.fetch });
    vi.stubEnv('SLACK_CLIENT_ID', '');
    await expect(signIn()).rejects.toMatchObject({ code: 'connector_sign_in_failed' });
    vi.stubEnv('SLACK_CLIENT_ID', slack.registration.client_id);
    vi.stubEnv('SLACK_CLIENT_SECRET', slack.registration.client_secret);
    try {
      const started = await signIn();
      expect(new URL(started.url).searchParams.get('client_id')).toBe('slack-app-client');
      await completeSignIn(db, {
        ...server.authorize(started.url),
        signedInUserId: member.userId,
        nonce: started.nonce,
        io: server.fetch,
      });
      expect(server.registrations).toEqual([]);
      expect(
        (await listConnectors(db, member)).find((entry) => entry.id === 'slack')?.connection,
      ).toMatchObject({ status: 'connected', read_tools: 1, write_tools: 1 });
      const turn = await TurnConnectors.open(db, { scope: member, io: server.fetch });
      const outcome = await turn.call(
        'slack__slack_search_public',
        { query: 'pricing' },
        { signal: AbortSignal.timeout(5000), maxChars: 4000 },
      );
      await turn.close();
      expect(outcome).toMatchObject({
        status: 'completed',
        text: '#seo: Pricing page FAQ ships Friday',
      });
      const row = await db
        .selectFrom('agent_connector_grants')
        .select(['id', 'token_revision'])
        .where('workspace_id', '=', member.workspaceId)
        .where('user_id', '=', member.userId)
        .executeTakeFirstOrThrow();
      await db
        .updateTable('agent_connector_grants')
        .set({ token_expires_at: new Date(Date.now() - 1000) })
        .where('id', '=', row.id)
        .execute();
      server.clientSecret = 'rotated-secret';
      vi.stubEnv('SLACK_CLIENT_SECRET', 'rotated-secret');
      expect(
        await grantToken(db, {
          grantId: row.id,
          workspaceId: member.workspaceId,
          io: server.fetch,
        }),
      ).toEqual({ token: 'access-2', revision: row.token_revision + 1 });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('signs a member in to Google Docs with the workspace client, offline access and a revocable refresh token', async () => {
    const member = await fixtures.scope();
    const server = new RecordedServer(googledocs);
    await setConnectorEnabled(db, { ...member, connectorId: 'googledocs', enabled: true });
    vi.stubEnv('GOOGLE_WORKSPACE_CLIENT_ID', googledocs.registration.client_id);
    vi.stubEnv('GOOGLE_WORKSPACE_CLIENT_SECRET', googledocs.registration.client_secret);
    try {
      const started = await startSignIn(db, {
        ...member,
        connectorId: 'googledocs',
        returnTo: null,
        io: server.fetch,
      });
      const authorize = new URL(started.url);
      expect(authorize.origin + authorize.pathname).toBe(
        'https://accounts.google.com/o/oauth2/v2/auth',
      );
      expect(authorize.searchParams.get('access_type')).toBe('offline');
      expect(authorize.searchParams.get('prompt')).toBe('consent');
      await completeSignIn(db, {
        ...server.authorize(started.url),
        signedInUserId: member.userId,
        nonce: started.nonce,
        io: server.fetch,
      });
      expect(server.registrations).toEqual([]);
      const turn = await TurnConnectors.open(db, { scope: member, io: server.fetch });
      expect(turn.definitions().map((tool) => tool.name)).toEqual([
        'googledocs__get_document',
        'googledocs__create_document',
      ]);
      const outcome = await turn.call(
        'googledocs__get_document',
        { document_id: '1abc' },
        { signal: AbortSignal.timeout(5000), maxChars: 4000 },
      );
      await turn.close();
      expect(outcome).toMatchObject({
        status: 'completed',
        text: 'Q1 AI visibility brief: publish the pricing FAQ',
      });
      await disconnectConnector(db, { ...member, connectorId: 'googledocs', io: server.fetch });
      expect(server.revoked).toEqual(['refresh-1', 'access-1']);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
