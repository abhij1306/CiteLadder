import { randomUUID } from 'node:crypto';

import {
  webAnalyticsViewSchema,
  type webAnalyticsViewInputSchema,
} from '@citeladder/contracts/web-analytics';
import type { z } from 'zod';

import type { Database } from '../db/database.ts';
import { ApiError } from '../errors.ts';

type ViewScope = Readonly<{ workspaceId: string; projectId: string }>;
type ViewInput = z.output<typeof webAnalyticsViewInputSchema>;

const columns = ['id', 'name', 'range', 'channel', 'path', 'tab', 'created_at'] as const;

function toView(row: {
  id: string;
  name: string;
  range: string;
  channel: string;
  path: string;
  tab: string;
  created_at: Date;
}) {
  return webAnalyticsViewSchema.parse({
    id: row.id,
    name: row.name,
    range: row.range,
    channel: row.channel || null,
    path: row.path,
    tab: row.tab || null,
    created_at: row.created_at.toISOString(),
  });
}

export async function listWebAnalyticsViews(db: Database, scope: ViewScope) {
  const rows = await db
    .selectFrom('web_analytics_views')
    .select(columns)
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .orderBy('name')
    .execute();
  return { items: rows.map(toView) };
}

export async function createWebAnalyticsView(db: Database, scope: ViewScope, input: ViewInput) {
  const row = await db
    .insertInto('web_analytics_views')
    .values({
      id: randomUUID(),
      workspace_id: scope.workspaceId,
      project_id: scope.projectId,
      name: input.name,
      range: input.range,
      channel: input.channel ?? '',
      path: input.path,
      tab: input.tab ?? '',
      created_at: new Date(),
    })
    .onConflict((conflict) => conflict.columns(['workspace_id', 'project_id', 'name']).doNothing())
    .returning(columns)
    .executeTakeFirst();
  if (row === undefined) throw new ApiError(409, 'A saved view with this name already exists');
  return toView(row);
}

export async function deleteWebAnalyticsView(db: Database, scope: ViewScope, viewId: string) {
  const deleted = await db
    .deleteFrom('web_analytics_views')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('id', '=', viewId)
    .executeTakeFirst();
  if (deleted.numDeletedRows === 0n) throw new ApiError(404, 'Saved view not found');
}
