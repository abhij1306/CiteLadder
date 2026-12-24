import type { AnalyticsKinds } from '../queue/executor.ts';
import { projectPerformanceRange, refreshTrafficSnapshot } from './snapshot.ts';

export const trafficKinds = {
  traffic_snapshot_refresh: { run: refreshTrafficSnapshot, onePerRunner: true },
  performance_range_projection: { run: projectPerformanceRange, onePerRunner: true },
} as const satisfies AnalyticsKinds;
