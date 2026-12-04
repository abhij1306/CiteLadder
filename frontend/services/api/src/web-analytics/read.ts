import {
  webAnalyticsReportSchema,
  type webAnalyticsRangeSchema,
} from '@citeladder/contracts/web-analytics';
import type { z } from 'zod';

import { policy } from '../config.ts';
import type { Database } from '../db/database.ts';

type Range = z.infer<typeof webAnalyticsRangeSchema>;
export type WebAnalyticsReport = z.infer<typeof webAnalyticsReportSchema>;

export async function readWebAnalytics(
  db: Database,
  scope: Readonly<{
    workspaceId: string;
    projectId: string;
    range: Range;
    channel?: string | null;
  }>,
): Promise<WebAnalyticsReport> {
  const snapshot = await db
    .selectFrom('web_analytics_snapshots')
    .select('report')
    .where('workspace_id', '=', scope.workspaceId)
    .where('project_id', '=', scope.projectId)
    .where('preset_window_days', '=', policy.analytics.preset_range_days[scope.range])
    .where('channel', '=', scope.channel ?? '')
    .where('formula_version', '=', policy.analytics.web_analytics.formula_version)
    .executeTakeFirst();
  const base = { project_id: scope.projectId, range: scope.range };
  if (snapshot === undefined) return { kind: 'not_synced', ...base };
  const report: unknown = snapshot.report;
  return webAnalyticsReportSchema.parse({
    channel: null,
    channel_options: [],
    ...(typeof report === 'object' && report !== null ? report : {}),
    kind: 'ready',
    ...base,
  });
}
