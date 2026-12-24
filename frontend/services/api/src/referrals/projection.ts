import { addDays, dayStart, utcDay } from '../calendar-days.ts';
import { policy } from '../config.ts';
import { compareText } from '../text-order.ts';
import { IdSample } from '../traffic/accumulators.ts';
import type { ReferralDay } from './days.ts';

const { analytics, referrals } = policy;

type ReferralFacts = Pick<ReferralDay, 'day' | 'referrals' | 'classificationIds'>;

type SeriesPoint = { date: string; value: number | null };
type SourceRow = { ai_source: string; sessions: number; share: number | null };

export type AiReferralsProjection = {
  metrics: { referral_volume: SeriesPoint[]; referral_share: SeriesPoint[]; sources: SourceRow[] };
  source_classification_ids: string[];
  source_classification_count: number;
  pendingBuckets: ReadonlySet<string>;
};

class ProjectionError extends Error {}

export function bucketStart(day: string, granularity: string): string {
  if (granularity === 'day') return day;
  if (granularity === 'week') return addDays(day, -((dayStart(day).getUTCDay() + 6) % 7));
  if (granularity === 'month') return `${day.slice(0, 7)}-01`;
  throw new ProjectionError(`unknown granularity: ${granularity}`);
}

function nextBucket(start: string, granularity: string): string {
  if (granularity !== 'month') return addDays(start, granularity === 'day' ? 1 : 7);
  const date = dayStart(start);
  date.setUTCMonth(date.getUTCMonth() + 1);
  return utcDay(date);
}

function bucketLabels(windowStart: string, windowEnd: string, granularity: string): string[] {
  const labels: string[] = [];
  for (
    let start = bucketStart(windowStart, granularity);
    start <= windowEnd;
    start = nextBucket(start, granularity)
  ) {
    labels.push(start > windowStart ? start : windowStart);
  }
  return labels;
}

const add = (map: Map<string, number>, key: string, value: number) =>
  map.set(key, (map.get(key) ?? 0) + value);

function windowSums(inWindow: readonly ReferralFacts[], granularity: string) {
  const bucketAi = new Map<string, number>();
  const bucketTotal = new Map<string, number>();
  const unclassified = new Set<string>();
  const sourceSessions = new Map<string, number>();
  let windowTotal = 0;
  const classificationIds = new IdSample();
  let classificationCount = 0;
  for (const { day, referrals: totals, classificationIds: ids } of inWindow) {
    if (!totals.reported) continue;
    const bucket = bucketStart(day, granularity);
    add(bucketTotal, bucket, totals.sessions);
    windowTotal += totals.sessions;
    if (totals.pending) unclassified.add(bucket);
    for (const [source, sessions] of totals.ai) {
      add(bucketAi, bucket, sessions);
      add(sourceSessions, source, sessions);
    }
    classificationCount += ids.total;
    for (const id of ids.ids()) classificationIds.add(id);
  }
  return {
    bucketAi,
    bucketTotal,
    unclassified,
    sourceSessions,
    windowTotal,
    classificationIds: { ids: classificationIds.ids(), total: classificationCount },
  };
}

export function buildAiReferralsProjection(options: {
  days: readonly ReferralFacts[];
  windowStart: string;
  windowEnd: string;
  granularity: string;
}): AiReferralsProjection {
  const { days, windowStart, windowEnd, granularity } = options;
  if (!analytics.snapshot_granularities.includes(granularity)) {
    throw new ProjectionError(`unknown AI Referrals granularity: ${granularity}`);
  }
  if (windowEnd < windowStart) {
    throw new ProjectionError('AI Referrals window_end before window_start');
  }
  const inWindow = days.filter(({ day }) => windowStart <= day && day <= windowEnd);

  const { bucketAi, bucketTotal, unclassified, sourceSessions, windowTotal, classificationIds } =
    windowSums(inWindow, granularity);

  const referralVolume: SeriesPoint[] = [];
  const referralShare: SeriesPoint[] = [];
  for (const label of bucketLabels(windowStart, windowEnd, granularity)) {
    const bucket = bucketStart(label, granularity);
    if (!bucketTotal.has(bucket) || unclassified.has(bucket)) {
      referralVolume.push({ date: label, value: null });
      referralShare.push({ date: label, value: null });
      continue;
    }
    const ai = bucketAi.get(bucket) ?? 0;
    const total = bucketTotal.get(bucket)!;
    referralVolume.push({ date: label, value: ai });
    referralShare.push({ date: label, value: total > 0 ? ai / total : null });
  }

  const sources: SourceRow[] =
    unclassified.size > 0
      ? []
      : [...sourceSessions]
          .filter(([source, sessions]) => sessions > 0 && source !== referrals.other_source)
          .map(([aiSource, sessions]) => ({
            ai_source: aiSource,
            sessions,
            share: windowTotal > 0 ? sessions / windowTotal : null,
          }))
          .sort((a, b) => b.sessions - a.sessions || compareText(a.ai_source, b.ai_source));

  return {
    metrics: { referral_volume: referralVolume, referral_share: referralShare, sources },
    source_classification_ids: classificationIds.ids,
    source_classification_count: classificationIds.total,
    pendingBuckets: unclassified,
  };
}
