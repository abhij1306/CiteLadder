import { policy } from '../config.ts';
import type { AnalyticsKinds } from '../queue/executor.ts';
import { acquireResearch } from './executor.ts';

export const searchIntelligenceKinds = {
  search_intelligence_acquisition: {
    run: acquireResearch,
    maxRuntimeSeconds: policy.search_intelligence.max_runtime_seconds,
  },
} as const satisfies AnalyticsKinds;
