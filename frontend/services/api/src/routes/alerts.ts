import {
  alertSettingsRequestSchema,
  alertSettingsSchema,
  alertWebhookRequestSchema,
  alertWebhookSchema,
} from '@citeladder/contracts/alerts';

import {
  clearSlackWebhook,
  readAlertSettings,
  saveAlertSettings,
  setSlackWebhook,
} from '../alerts/settings.ts';
import { policy } from '../config.ts';
import { readBody } from '../http/body.ts';
import { defineDeleteRoute, defineGetRoute, definePutRoute, projectScopeOf } from './define.ts';

const family = 'alerts';
const settingsPath = '/api/v1/projects/{project_id}/alerts/settings';
const webhookPath = '/api/v1/alerts/slack-webhook';
const projectParams = {
  path: { project_id: { scalar: { kind: 'uuid' }, required: true } },
  query: {},
} as const;
const empty = { path: {}, query: {} } as const;

export const alertRoutes = [
  defineGetRoute({
    family,
    authorize: 'active-project',
    path: settingsPath,
    params: projectParams,
    response: alertSettingsSchema,
    handle: ({ c, db }, { path }) =>
      readAlertSettings(db, projectScopeOf(c, path.project_id), {
        userId: c.get('user').id,
        seesMembers: c.get('workspace').allows('write'),
      }),
  }),
  definePutRoute({
    family,
    authorize: 'active-project',
    path: settingsPath,
    capability: 'write',
    params: projectParams,
    body: alertSettingsRequestSchema,
    response: alertSettingsSchema,
    async handle({ c, db }, { path }) {
      return saveAlertSettings(db, {
        scope: projectScopeOf(c, path.project_id),
        userId: c.get('user').id,
        request: await readBody(c, alertSettingsRequestSchema),
      });
    },
  }),
  definePutRoute({
    family,
    path: webhookPath,
    capability: 'manage_credentials',
    params: empty,
    body: alertWebhookRequestSchema,
    response: alertWebhookSchema,
    async handle({ c, db, config }) {
      const { url } = await readBody(c, alertWebhookRequestSchema);
      return setSlackWebhook(db, {
        workspaceId: c.get('workspace').workspaceId,
        userId: c.get('user').id,
        url,
        encryptionKey: String(config.settings.of(policy.settings.encryption_key)),
      });
    },
  }),
  defineDeleteRoute({
    family,
    path: webhookPath,
    capability: 'manage_credentials',
    params: empty,
    handle: ({ c, db }) => clearSlackWebhook(db, c.get('workspace').workspaceId),
  }),
];
