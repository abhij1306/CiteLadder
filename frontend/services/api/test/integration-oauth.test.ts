import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { policy } from '../src/config.ts';
import { IntegrationClient } from '../src/integrations/client.ts';
import {
  claimRevocation,
  disconnectConnection,
  markGrantRevoked,
} from '../src/integrations/grants.ts';
import { completeOAuth, startOAuth, stateReturnPath } from '../src/integrations/oauth.ts';
import { seedProject } from './referral-fixtures.ts';
import { Fixtures, testDatabase } from './support.ts';

const db = testDatabase();
const fixtures = new Fixtures(db);
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});
afterAll(async () => {
  await fixtures.cleanup();
  await db.destroy();
});

function configureOAuth() {
  vi.stubEnv(policy.settings.integration_google_client_id.env[0]!, 'test-client');
  vi.stubEnv(policy.settings.integration_google_client_secret.env[0]!, 'test-secret');
  const fetch = vi.fn(
    async () =>
      new Response(
        JSON.stringify({
          access_token: 'recorded-access',
          refresh_token: 'recorded-refresh',
          expires_in: 3600,
        }),
        { status: 200 },
      ),
  );
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

async function connectedGsc() {
  configureOAuth();
  const userId = await fixtures.user();
  const workspaceId = await fixtures.ownedWorkspace(userId);
  const consent = async () => {
    const start = await startOAuth(db, { userId, workspaceId, provider: 'gsc' });
    await completeOAuth(db, {
      signedInUserId: userId,
      provider: 'gsc',
      code: 'recorded-code',
      nonce: start.nonce,
      state: new URL(start.url).searchParams.get('state')!,
    });
  };
  await consent();
  const gsc = await db
    .selectFrom('integration_connections')
    .select(['id', 'grant_id'])
    .where('workspace_id', '=', workspaceId)
    .where('provider', '=', 'gsc')
    .executeTakeFirstOrThrow();
  return { workspaceId, consent, gsc };
}

describe('integration OAuth state and persistence', () => {
  it.each(['member', 'viewer', 'removed'])(
    'rejects %s authority before code exchange',
    async (role) => {
      const fetch = configureOAuth();
      const userId = await fixtures.user();
      const workspaceId = await fixtures.ownedWorkspace(userId);
      const start = await startOAuth(db, { userId, workspaceId, provider: 'gsc' });
      if (role === 'removed')
        await db.deleteFrom('workspace_members').where('workspace_id', '=', workspaceId).execute();
      else
        await db
          .updateTable('workspace_members')
          .set({ role })
          .where('workspace_id', '=', workspaceId)
          .execute();
      await expect(
        completeOAuth(db, {
          signedInUserId: userId,
          provider: 'gsc',
          code: 'recorded-code',
          nonce: start.nonce,
          state: new URL(start.url).searchParams.get('state')!,
        }),
      ).rejects.toMatchObject({ code: 'oauth_state_invalid' });
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each(['member', 'removed'])(
    'writes nothing when %s authority changes during exchange',
    async (role) => {
      configureOAuth();
      const userId = await fixtures.user();
      const workspaceId = await fixtures.ownedWorkspace(userId);
      const start = await startOAuth(db, { userId, workspaceId, provider: 'gsc' });
      const exchange = vi
        .spyOn(IntegrationClient.prototype, 'token')
        .mockImplementationOnce(async () => {
          await db.transaction().execute(async (trx) => {
            await trx
              .selectFrom('workspaces')
              .select('id')
              .where('id', '=', workspaceId)
              .forUpdate()
              .executeTakeFirstOrThrow();
            if (role === 'removed')
              await trx
                .deleteFrom('workspace_members')
                .where('workspace_id', '=', workspaceId)
                .execute();
            else
              await trx
                .updateTable('workspace_members')
                .set({ role })
                .where('workspace_id', '=', workspaceId)
                .execute();
          });
          return { accessToken: 'recorded', refreshToken: 'recorded', expiresIn: 3600, scopes: [] };
        });
      try {
        await expect(
          completeOAuth(db, {
            signedInUserId: userId,
            provider: 'gsc',
            code: 'recorded-code',
            nonce: start.nonce,
            state: new URL(start.url).searchParams.get('state')!,
          }),
        ).rejects.toMatchObject({ code: 'oauth_state_invalid' });
        for (const table of [
          'integration_oauth_grants',
          'integration_connections',
          'integration_events',
        ] as const) {
          expect(
            await db
              .selectFrom(table)
              .select('id')
              .where('workspace_id', '=', workspaceId)
              .execute(),
          ).toEqual([]);
        }
      } finally {
        exchange.mockRestore();
      }
    },
  );

  it('allows an admin to complete credential consent', async () => {
    configureOAuth();
    const ownerId = await fixtures.user();
    const userId = await fixtures.user();
    const workspaceId = await fixtures.ownedWorkspace(ownerId);
    await fixtures.member(workspaceId, userId, 'admin');
    const start = await startOAuth(db, { userId, workspaceId, provider: 'gsc' });
    await completeOAuth(db, {
      signedInUserId: userId,
      provider: 'gsc',
      code: 'recorded-code',
      nonce: start.nonce,
      state: new URL(start.url).searchParams.get('state')!,
    });
    expect(
      await db
        .selectFrom('integration_oauth_grants')
        .select('status')
        .where('workspace_id', '=', workspaceId)
        .executeTakeFirst(),
    ).toMatchObject({ status: 'connected' });
  });
  it('binds callback state to the browser, persists one Google grant, and rejects replay', async () => {
    const fetch = configureOAuth();
    const userId = await fixtures.user();
    const workspaceId = await fixtures.ownedWorkspace(userId);
    const start = await startOAuth(db, { userId, workspaceId, provider: 'gsc' });
    const state = new URL(start.url).searchParams.get('state')!;
    const callback = {
      provider: 'gsc',
      code: 'recorded-code',
      state,
      nonce: start.nonce,
      signedInUserId: userId,
    };
    await expect(completeOAuth(db, { ...callback, nonce: 'wrong-browser' })).rejects.toMatchObject({
      code: 'oauth_state_invalid',
    });
    for (const signedInUserId of [null, await fixtures.user()])
      await expect(completeOAuth(db, { ...callback, signedInUserId })).rejects.toMatchObject({
        code: 'oauth_state_invalid',
      });
    expect(fetch).not.toHaveBeenCalled();
    await completeOAuth(db, callback);
    await expect(completeOAuth(db, callback)).rejects.toMatchObject({
      code: 'oauth_state_invalid',
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    const grant = await db
      .selectFrom('integration_oauth_grants')
      .selectAll()
      .where('workspace_id', '=', workspaceId)
      .executeTakeFirstOrThrow();
    expect(new IntegrationClient({}).secrets.cipher.decrypt(grant.refresh_token_encrypted)).toBe(
      'recorded-refresh',
    );
    const connections = await db
      .selectFrom('integration_connections')
      .select('provider')
      .where('workspace_id', '=', workspaceId)
      .where('grant_id', '=', grant.id)
      .execute();
    expect(connections.map((row) => row.provider).sort()).toEqual(['ga4', 'gsc']);
  });

  it('asks only for the Merchant Center scope on top of earlier grants and adds its connection', async () => {
    const fetch = configureOAuth();
    const userId = await fixtures.user();
    const workspaceId = await fixtures.ownedWorkspace(userId);
    const gscStart = new URL((await startOAuth(db, { userId, workspaceId, provider: 'gsc' })).url);
    const start = await startOAuth(db, { userId, workspaceId, provider: 'merchant_center' });
    const authorize = new URL(start.url);
    expect(gscStart.searchParams.get('scope')).toBe(
      policy.integrations.transport.INTEGRATION_OAUTH_SCOPES.google_oauth.join(' '),
    );
    expect(gscStart.searchParams.get('include_granted_scopes')).toBeNull();
    expect(authorize.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/content');
    expect(authorize.searchParams.get('include_granted_scopes')).toBe('true');
    fetch.mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({
            access_token: 'recorded-access',
            refresh_token: 'recorded-refresh',
            expires_in: 3600,
            scope:
              'https://www.googleapis.com/auth/webmasters.readonly https://www.googleapis.com/auth/content',
          }),
          { status: 200 },
        ),
    );
    await completeOAuth(db, {
      signedInUserId: userId,
      provider: 'merchant_center',
      code: 'recorded-code',
      nonce: start.nonce,
      state: authorize.searchParams.get('state')!,
    });
    const connections = await db
      .selectFrom('integration_connections')
      .select('provider')
      .where('workspace_id', '=', workspaceId)
      .execute();
    expect(connections.map((row) => row.provider).sort()).toEqual(['gsc', 'merchant_center']);
  });

  it('connects only Merchant Center from a content-only grant and keeps its scope on later Google consent', async () => {
    const fetch = configureOAuth();
    const userId = await fixtures.user();
    const workspaceId = await fixtures.ownedWorkspace(userId);
    const start = await startOAuth(db, { userId, workspaceId, provider: 'merchant_center' });
    const authorize = new URL(start.url);
    fetch.mockImplementationOnce(
      async () =>
        new Response(
          JSON.stringify({
            access_token: 'recorded-access',
            refresh_token: 'recorded-refresh',
            expires_in: 3600,
            scope: 'https://www.googleapis.com/auth/content',
          }),
          { status: 200 },
        ),
    );
    await completeOAuth(db, {
      signedInUserId: userId,
      provider: 'merchant_center',
      code: 'recorded-code',
      nonce: start.nonce,
      state: authorize.searchParams.get('state')!,
    });
    const connections = await db
      .selectFrom('integration_connections')
      .select('provider')
      .where('workspace_id', '=', workspaceId)
      .execute();
    expect(connections.map((row) => row.provider)).toEqual(['merchant_center']);
    const gscStart = new URL((await startOAuth(db, { userId, workspaceId, provider: 'gsc' })).url);
    expect(gscStart.searchParams.get('include_granted_scopes')).toBe('true');
  });

  it('refuses a Merchant Center consent that omits its scope or narrows the connected Google grant', async () => {
    const fetch = configureOAuth();
    const userId = await fixtures.user();
    const workspaceId = await fixtures.ownedWorkspace(userId);
    const gsc = await startOAuth(db, { userId, workspaceId, provider: 'gsc' });
    await completeOAuth(db, {
      signedInUserId: userId,
      provider: 'gsc',
      code: 'recorded-code',
      nonce: gsc.nonce,
      state: new URL(gsc.url).searchParams.get('state')!,
    });
    const consent = async (scope: string) => {
      const start = await startOAuth(db, { userId, workspaceId, provider: 'merchant_center' });
      fetch.mockImplementationOnce(
        async () =>
          new Response(
            JSON.stringify({
              access_token: 'other-access',
              refresh_token: 'other-refresh',
              expires_in: 3600,
              scope,
            }),
            { status: 200 },
          ),
      );
      return completeOAuth(db, {
        signedInUserId: userId,
        provider: 'merchant_center',
        code: 'recorded-code',
        nonce: start.nonce,
        state: new URL(start.url).searchParams.get('state')!,
      });
    };
    await expect(
      consent(policy.integrations.transport.INTEGRATION_OAUTH_SCOPES.google_oauth.join(' ')),
    ).rejects.toMatchObject({ code: 'oauth_scope_missing' });
    await expect(consent('https://www.googleapis.com/auth/content')).rejects.toMatchObject({
      code: 'oauth_account_mismatch',
    });
    const grant = await db
      .selectFrom('integration_oauth_grants')
      .select('refresh_token_encrypted')
      .where('workspace_id', '=', workspaceId)
      .executeTakeFirstOrThrow();
    expect(new IntegrationClient({}).secrets.cipher.decrypt(grant.refresh_token_encrypted)).toBe(
      'recorded-refresh',
    );
    const connections = await db
      .selectFrom('integration_connections')
      .select('provider')
      .where('workspace_id', '=', workspaceId)
      .execute();
    expect(connections.map((row) => row.provider).sort()).toEqual(['ga4', 'gsc']);
  });

  it('checks current workspace membership before exchanging a consumed callback state', async () => {
    const fetch = configureOAuth();
    const userId = await fixtures.user();
    const workspaceId = await fixtures.ownedWorkspace(userId);
    const start = await startOAuth(db, { userId, workspaceId, provider: 'gsc' });
    await db
      .deleteFrom('workspace_members')
      .where('workspace_id', '=', workspaceId)
      .where('user_id', '=', userId)
      .execute();
    await expect(
      completeOAuth(db, {
        signedInUserId: userId,
        provider: 'gsc',
        code: 'recorded-code',
        nonce: start.nonce,
        state: new URL(start.url).searchParams.get('state')!,
      }),
    ).rejects.toMatchObject({ code: 'oauth_state_invalid' });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('carries only an allowed app path through the signed state', async () => {
    configureOAuth();
    const userId = await fixtures.user();
    const workspaceId = await fixtures.ownedWorkspace(userId);
    const stateFor = async (returnTo: string) =>
      new URL(
        (await startOAuth(db, { userId, workspaceId, provider: 'gsc', returnTo })).url,
      ).searchParams.get('state')!;
    expect(
      await stateReturnPath(await stateFor('/search-intelligence?connected=gsc&tab=demand')),
    ).toBe('/search-intelligence?tab=demand');
    for (const hostile of [
      '//evil.test',
      'https://evil.test/search-intelligence',
      '/admin',
      '/demand',
      'search-intelligence',
    ])
      expect(await stateReturnPath(await stateFor(hostile))).toBeNull();
    expect(await stateReturnPath('forged.state.value')).toBeNull();
  });

  it('refuses a reconnect while a revocation is claimed and keeps only new tokens after it', async () => {
    const { workspaceId, consent, gsc } = await connectedGsc();
    await disconnectConnection(db, { workspaceId, connectionId: gsc.id });
    const claim = { workspaceId, grantId: gsc.grant_id, claimId: crypto.randomUUID() };
    const claimed = await claimRevocation(db, claim);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ access_token: 'second-access', expires_in: 3600 })),
    );
    await expect(consent()).rejects.toMatchObject({ code: 'oauth_revocation_in_progress' });
    const grant = () =>
      db
        .selectFrom('integration_oauth_grants')
        .selectAll()
        .where('id', '=', gsc.grant_id)
        .executeTakeFirstOrThrow();
    expect((await grant()).status).toBe('pending_revocation');

    await markGrantRevoked(db, { ...claim, tokenRevision: claimed!.token_revision });
    await consent();
    const reconnected = await grant();
    const cipher = new IntegrationClient({}).secrets.cipher;
    expect({
      status: reconnected.status,
      access: cipher.decrypt(reconnected.access_token_encrypted),
      refresh: reconnected.refresh_token_encrypted,
    }).toEqual({ status: 'connected', access: 'second-access', refresh: '' });
  });

  it('queues a catch-up sync for mapped properties when a grant is reconnected', async () => {
    const { workspaceId, consent, gsc } = await connectedGsc();
    const projectId = await seedProject(db, workspaceId);
    await db
      .insertInto('integration_property_mappings')
      .values({
        id: crypto.randomUUID(),
        workspace_id: workspaceId,
        connection_id: gsc.id,
        provider: 'gsc',
        property_ref: 'https://example.test',
        project_id: projectId,
        status: 'active',
        created_at: new Date(),
        updated_at: new Date(),
      })
      .execute();
    await db
      .updateTable('integration_oauth_grants')
      .set({ status: 'needs_reauth' })
      .where('id', '=', gsc.grant_id)
      .execute();
    await consent();
    const runs = await db
      .selectFrom('integration_sync_runs')
      .select(['sync_kind', 'status'])
      .where('connection_id', '=', gsc.id)
      .execute();
    expect(runs).toEqual([{ sync_kind: 'catch_up', status: 'queued' }]);
  });
});
