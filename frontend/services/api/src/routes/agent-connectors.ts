import { agentConnectorListSchema } from '@citeladder/contracts/agent-connectors';
import type { Context } from 'hono';
import { getCookie } from 'hono/cookie';
import { z } from 'zod';
import { signedInUserId } from '../auth/session.ts';
import type { AppEnv } from '../context.ts';
import { agentConnectors } from '../config/agent-connectors.ts';
import { revokeAllow } from '../connectors/allows.ts';
import { disconnectConnector, listConnectors, setConnectorEnabled } from '../connectors/grants.ts';
import { ConnectorError } from '../connectors/http.ts';
import { completeSignIn, startSignIn } from '../connectors/sign-in.ts';
import { integrationSecrets } from '../integrations/config.ts';
import { oauthCookieOptions, oauthReturnPath } from '../integrations/oauth.ts';
import { getLogger } from '../logging.ts';
import {
  defineDeleteRoute,
  defineGetRoute,
  definePutRoute,
  fromAnotherSite,
  type ProductRoute,
} from './define.ts';

const family = 'agent-connectors';
const base = '/api/v1/agent/connectors';
const uuid = { scalar: { kind: 'uuid' }, required: true } as const;
const connectorPath = {
  workspace_id: uuid,
  connector_id: { scalar: { kind: 'str', maxLength: 64 }, required: true },
} as const;
const workspaceBase = `${base}/workspaces/{workspace_id}/{connector_id}`;
const memberRoute = { family, authorize: 'workspace-path' } as const;
const optional = { scalar: { kind: 'str' }, required: false } as const;
const cookie = agentConnectors.transaction_cookie;
const logger = getLogger('api.agent.connectors');

function member(c: Context<AppEnv>) {
  return { workspaceId: c.get('workspace').workspaceId, userId: c.get('user').id };
}

function landing(
  { params, returnTo }: { params: Record<string, string>; returnTo: string | null },
  setCookie: string,
) {
  const target = new URL(
    returnTo ?? agentConnectors.landing_path,
    `${integrationSecrets().frontendUrl}/`,
  );
  for (const [key, value] of Object.entries(params)) target.searchParams.set(key, value);
  const headers = new Headers({ location: target.toString() });
  headers.append('set-cookie', setCookie);
  return new Response(null, { status: 302, headers });
}

const clearCookie = () =>
  `${cookie}=; ${oauthCookieOptions(0, agentConnectors.transaction_cookie_path)}`;

function failureCode(error: unknown) {
  if (error instanceof ConnectorError) return error.code;
  logger.exception('connector_sign_in_failed', error);
  return 'connector_sign_in_failed';
}

export const agentConnectorRoutes: readonly ProductRoute[] = [
  defineGetRoute({
    family,
    path: base,
    capability: 'read',
    params: { path: {}, query: {} },
    response: agentConnectorListSchema,
    handle: async ({ c, db }) => ({ items: await listConnectors(db, member(c)) }),
  }),
  definePutRoute({
    ...memberRoute,
    path: `${workspaceBase}/enablement`,
    status: 204,
    capability: 'manage_credentials',
    raw: true,
    params: { path: connectorPath, query: {} },
    response: z.null(),
    handle: async ({ c, db }, { path }) => {
      await setConnectorEnabled(db, {
        ...member(c),
        connectorId: path.connector_id,
        enabled: true,
      });
      return c.body(null, 204);
    },
  }),
  defineDeleteRoute({
    ...memberRoute,
    path: `${workspaceBase}/enablement`,
    capability: 'manage_credentials',
    params: { path: connectorPath, query: {} },
    handle: ({ c, db }, { path }) =>
      setConnectorEnabled(db, { ...member(c), connectorId: path.connector_id, enabled: false }),
  }),
  defineDeleteRoute({
    ...memberRoute,
    path: `${workspaceBase}/connection`,
    capability: 'run',
    params: { path: connectorPath, query: {} },
    handle: ({ c, db }, { path }) =>
      disconnectConnector(db, { ...member(c), connectorId: path.connector_id, io: fetch }),
  }),
  defineDeleteRoute({
    ...memberRoute,
    path: `${workspaceBase}/allows/{tool_name}`,
    capability: 'run',
    params: {
      path: {
        ...connectorPath,
        tool_name: { scalar: { kind: 'str', maxLength: 64 }, required: true },
      },
      query: {},
    },
    handle: ({ c, db }, { path }) =>
      revokeAllow(db, { ...member(c), connectorId: path.connector_id, tool: path.tool_name }),
  }),
  defineGetRoute({
    ...memberRoute,
    path: `${workspaceBase}/connect`,
    capability: 'run',
    raw: true,
    params: { path: connectorPath, query: { return_to: optional } },
    response: z.null(),
    async handle({ c, db }, { path, query }) {
      const returnTo = oauthReturnPath(query.return_to);
      if (fromAnotherSite(c))
        return landing(
          { params: { error: 'connector_state_invalid' }, returnTo: null },
          clearCookie(),
        );
      try {
        const started = await startSignIn(db, {
          ...member(c),
          connectorId: path.connector_id,
          returnTo,
          io: fetch,
        });
        const headers = new Headers({ location: started.url });
        headers.append(
          'set-cookie',
          `${cookie}=${started.nonce}; ${oauthCookieOptions(started.maxAge, agentConnectors.transaction_cookie_path)}`,
        );
        return new Response(null, { status: 302, headers });
      } catch (error) {
        const params = { connector: path.connector_id, error: failureCode(error) };
        return landing({ params, returnTo }, clearCookie());
      }
    },
  }),
  defineGetRoute({
    family,
    path: agentConnectors.callback_path,
    authorize: 'public',
    raw: true,
    params: { path: {}, query: { code: optional, state: optional, error: optional } },
    response: z.null(),
    async handle({ c, db, config }, { query }) {
      if (query.code && !query.state && !query.error)
        return landing({ params: {}, returnTo: null }, clearCookie());
      if (query.error || !query.code || !query.state)
        return landing(
          {
            params: { error: query.error ? 'connector_sign_in_failed' : 'connector_state_invalid' },
            returnTo: null,
          },
          clearCookie(),
        );
      try {
        const done = await completeSignIn(db, {
          state: query.state,
          code: query.code,
          nonce: getCookie(c, cookie) ?? '',
          signedInUserId: await signedInUserId(c, config, db),
          io: fetch,
        });
        return landing(
          {
            params: { connector: done.connectorId, connected: done.connectorId },
            returnTo: done.returnTo,
          },
          clearCookie(),
        );
      } catch (error) {
        return landing({ params: { error: failureCode(error) }, returnTo: null }, clearCookie());
      }
    },
  }),
];
