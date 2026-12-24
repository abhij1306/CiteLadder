import { aiTrafficKinds } from '../ai-traffic/analytics-kinds.ts';
import { alertKinds } from '../alerts/analytics-kinds.ts';
import { commerceKinds } from '../commerce/analytics-kinds.ts';
import { contentGapKinds } from '../content-gaps/analytics-kinds.ts';
import { crawlLogKinds } from '../crawl-logs/analytics-kinds.ts';
import { demandKinds } from '../demand/analytics-kinds.ts';
import { opportunityKinds } from '../opportunities/analytics-kinds.ts';
import { pageDocumentKinds } from '../page-documents/analytics-kinds.ts';
import { perceptionKinds } from '../perception/analytics-kinds.ts';
import { rankTrackingKinds } from '../rank-tracking/analytics-kinds.ts';
import type { AnalyticsKind, AnalyticsKinds } from '../queue/executor.ts';
import { referralKinds } from '../referrals/analytics-kinds.ts';
import { searchIntelligenceKinds } from '../search-intelligence/analytics-kinds.ts';
import { internalLinkKinds } from '../site-health/analytics-kinds.ts';
import { sourcePageKinds } from '../source-pages/analytics-kinds.ts';
import { compareText } from '../text-order.ts';
import { trafficKinds } from '../traffic/analytics-kinds.ts';
import { webAnalyticsKinds } from '../web-analytics/analytics-kinds.ts';

export const ANALYTICS_KINDS: AnalyticsKinds = Object.freeze({
  ...crawlLogKinds,
  ...aiTrafficKinds,
  ...commerceKinds,
  ...searchIntelligenceKinds,
  ...sourcePageKinds,
  ...contentGapKinds,
  ...pageDocumentKinds,
  ...internalLinkKinds,
  ...referralKinds,
  ...trafficKinds,
  ...demandKinds,
  ...opportunityKinds,
  ...perceptionKinds,
  ...rankTrackingKinds,
  ...webAnalyticsKinds,
  ...alertKinds,
});

export const ANALYTICS_KIND_NAMES: readonly string[] =
  Object.keys(ANALYTICS_KINDS).sort(compareText);

const registered = Object.entries(ANALYTICS_KINDS);

export const ANALYTICS_LEASE_TTL_SECONDS: Readonly<Record<string, number>> = Object.fromEntries(
  registered.flatMap(([kind, { leaseTtlSeconds }]) =>
    leaseTtlSeconds === undefined ? [] : [[kind, leaseTtlSeconds] as const],
  ),
);

export const ANALYTICS_MAX_RUNTIME_SECONDS: Readonly<Record<string, number>> = Object.fromEntries(
  registered.flatMap(([kind, { maxRuntimeSeconds }]) =>
    maxRuntimeSeconds === undefined ? [] : [[kind, maxRuntimeSeconds] as const],
  ),
);

export const ANALYTICS_WEB_FETCH_KINDS: readonly string[] = ANALYTICS_KIND_NAMES.filter(
  (kind) => ANALYTICS_KINDS[kind]?.fetchesWeb,
);

export const ANALYTICS_PROVIDER_WAIT_KINDS: readonly string[] = ANALYTICS_KIND_NAMES.filter(
  (kind) => ANALYTICS_KINDS[kind]?.waitsOnProvider,
);

export const ANALYTICS_LONG_PROVIDER_KINDS: readonly string[] =
  ANALYTICS_PROVIDER_WAIT_KINDS.filter((kind) => ANALYTICS_MAX_RUNTIME_SECONDS[kind] !== undefined);

export const ANALYTICS_PARALLEL_KINDS: readonly string[] = ANALYTICS_KIND_NAMES.filter(
  (kind) => ANALYTICS_KINDS[kind]?.parallelPerProject,
);

export const ANALYTICS_ONE_PER_RUNNER_KINDS: readonly string[] = ANALYTICS_KIND_NAMES.filter(
  (kind) => ANALYTICS_KINDS[kind]?.onePerRunner,
);

export const ANALYTICS_COMPUTE_KINDS: readonly string[] = ANALYTICS_KIND_NAMES.filter(
  (kind) => !ANALYTICS_KINDS[kind]?.fetchesWeb && !ANALYTICS_KINDS[kind]?.onePerRunner,
);

export const ANALYTICS_COMPENSATORS: Readonly<
  Record<string, NonNullable<AnalyticsKind['compensate']>>
> = Object.fromEntries(
  registered.flatMap(([kind, { compensate }]) =>
    compensate === undefined ? [] : [[kind, compensate] as const],
  ),
);
