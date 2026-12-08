import { policy } from '../config.ts';
import type { AnalyticsKinds } from '../queue/executor.ts';
import { rankChecksRun } from './derive.ts';

export const rankTrackingKinds = {
  rank_tracking_checks: {
    run: rankChecksRun,
    leaseTtlSeconds: policy.rank_tracking.lease_ttl_seconds,
  },
} as const satisfies AnalyticsKinds;
