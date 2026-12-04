import type { AnalyticsKinds } from '../queue/executor.ts';
import { refreshWebAnalyticsSnapshot } from './snapshot.ts';

export const webAnalyticsKinds = {
  web_analytics_snapshot_refresh: { run: refreshWebAnalyticsSnapshot },
} as const satisfies AnalyticsKinds;
