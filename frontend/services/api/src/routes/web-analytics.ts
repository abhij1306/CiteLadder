import {
  webAnalyticsRangeSchema,
  webAnalyticsReportSchema,
  webAnalyticsViewInputSchema,
  webAnalyticsViewListSchema,
  webAnalyticsViewSchema,
} from '@citeladder/contracts/web-analytics';

import { readBody } from '../http/body.ts';
import { readWebAnalytics } from '../web-analytics/read.ts';
import {
  createWebAnalyticsView,
  deleteWebAnalyticsView,
  listWebAnalyticsViews,
} from '../web-analytics/views.ts';
import { defineDeleteRoute, defineGetRoute, definePostRoute } from './define.ts';

const uuid = { scalar: { kind: 'uuid' }, required: true } as const;
const projectPath = { project_id: uuid } as const;
const viewsRoot = '/api/v1/projects/{project_id}/web-analytics/views';
const views = { family: 'web-analytics', authorize: 'active-project' } as const;

export const webAnalyticsRoutes = [
  defineGetRoute({
    family: 'web-analytics',
    authorize: 'project',
    path: '/api/v1/projects/{project_id}/web-analytics',
    params: {
      path: { project_id: { scalar: { kind: 'uuid' }, required: true } },
      query: {
        range: {
          scalar: { kind: 'literal', values: webAnalyticsRangeSchema.options },
          required: true,
        },
        channel: { scalar: { kind: 'str', maxLength: 128 }, required: false },
      },
    },
    response: webAnalyticsReportSchema,
    async handle({ c, db }, { path, query }) {
      return readWebAnalytics(db, {
        workspaceId: c.get('workspace').workspaceId,
        projectId: path.project_id,
        range: query.range,
        channel: query.channel ?? null,
      });
    },
  }),
  defineGetRoute({
    ...views,
    path: viewsRoot,
    params: { path: projectPath, query: {} },
    response: webAnalyticsViewListSchema,
    handle: ({ c, db }, { path }) =>
      listWebAnalyticsViews(db, {
        workspaceId: c.get('workspace').workspaceId,
        projectId: path.project_id,
      }),
  }),
  definePostRoute({
    ...views,
    path: viewsRoot,
    capability: 'write',
    status: 201,
    params: { path: projectPath, query: {} },
    body: webAnalyticsViewInputSchema,
    response: webAnalyticsViewSchema,
    handle: async ({ c, db }, { path }) =>
      createWebAnalyticsView(
        db,
        { workspaceId: c.get('workspace').workspaceId, projectId: path.project_id },
        await readBody(c, webAnalyticsViewInputSchema),
      ),
  }),
  defineDeleteRoute({
    ...views,
    path: `${viewsRoot}/{view_id}`,
    capability: 'write',
    params: { path: { ...projectPath, view_id: uuid }, query: {} },
    async handle({ c, db }, { path }) {
      await deleteWebAnalyticsView(
        db,
        { workspaceId: c.get('workspace').workspaceId, projectId: path.project_id },
        path.view_id,
      );
    },
  }),
];
