import { randomUUID } from 'node:crypto';

import { policy } from '../config.ts';
import { subjectXactLock } from '../db/advisory-lock.ts';
import {
  InputsChangedError,
  payloadWindow,
  requireProject,
  type Executor,
} from '../queue/executor.ts';
import { addDays } from '../calendar-days.ts';
import { projectReferralDays } from './days.ts';
import { referralExtras } from './extras.ts';
import { referralLandingPages } from './landing.ts';
import { bucketStart, buildAiReferralsProjection } from './projection.ts';
import { compareText, textSpan } from '../text-order.ts';
import { isNonEmpty } from '../lists.ts';
import { observesZero, partitionAnchor, partitionEpoch } from '../integrations/partitions.ts';
import { insightsRefresh } from '../config/ai-traffic.ts';
import { enqueueCoalesced } from '../queue/enqueue.ts';

const { analytics, referrals } = policy;
const SOURCE_MEDIUM = referrals.datasets.source_medium_daily;

type RefreshWindow = { start: string; end: string; granularity: string; presetDays: number | null };

function refreshWindows(
  windowStart: string,
  windowEnd: string,
  anchor: string | null,
): RefreshWindow[] {
  const granularities = [...analytics.snapshot_granularities].sort(compareText);
  const windows: RefreshWindow[] = granularities.map((granularity) => ({
    start: windowStart,
    end: windowEnd,
    granularity,
    presetDays: null,
  }));
  if (anchor === null) return windows;
  for (const days of analytics.snapshot_window_days)
    for (const granularity of granularities)
      windows.push({
        start: addDays(anchor, -(days - 1)),
        end: anchor,
        granularity,
        presetDays: days,
      });
  return windows;
}

export const refreshAiReferralsSnapshot: Executor = async (task, { db, checkCancelled }) => {
  const projectId = requireProject(task);
  const { windowStart, windowEnd } = payloadWindow(task);
  await db.transaction().execute(async (trx) => {
    await subjectXactLock(trx, `${task.workspace_id}:${projectId}:referrals`);
    const anchor = await partitionAnchor(trx, task.workspace_id, projectId, SOURCE_MEDIUM);
    const epoch = await partitionEpoch(trx, { workspaceId: task.workspace_id, projectId });
    const windows = refreshWindows(windowStart, windowEnd, anchor);
    if (!isNonEmpty(windows)) throw new Error('Expected at least one referral refresh window');
    const scope = { workspaceId: task.workspace_id, projectId, ...textSpan(windows) };

    const projected = await projectReferralDays(trx, scope, checkCancelled);
    if ((await partitionEpoch(trx, scope)) !== epoch)
      throw new InputsChangedError('Integration partitions changed during Referrals projection');
    for (const window of windows) {
      const projection = buildAiReferralsProjection({
        days: projected.days,
        windowStart: window.start,
        windowEnd: window.end,
        granularity: window.granularity,
      });
      const inBucket = (day: string, point: string) =>
        day >= window.start &&
        day <= window.end &&
        bucketStart(day, window.granularity) === bucketStart(point, window.granularity);
      const classificationPending = (point: string) =>
        projection.pendingBuckets.has(bucketStart(point, window.granularity));
      const extras = referralExtras(projected, window.start, window.end);
      const landingForPreviousRelease = await referralLandingPages(
        trx,
        { ...scope, start: window.start, end: window.end },
        extras.currency_code !== null,
      );
      const content = {
        preset_window_days: window.presetDays,
        metrics: JSON.stringify({
          ...projection.metrics,
          ...extras,
          landing: landingForPreviousRelease.pages,
          source_classification_count: projection.source_classification_count,
          ...Object.fromEntries(
            ['referral_volume', 'referral_share'].map((series) => [
              series,
              projection.metrics[series as 'referral_volume' | 'referral_share'].map((point) => {
                const days = projected.quality[SOURCE_MEDIUM]!.filter((q) =>
                  inBucket(q.day, point.date),
                );
                const bad = !days.every(observesZero);
                let value = point.value;
                if (bad && value === 0) value = null;
                else if (
                  series === 'referral_volume' &&
                  value === null &&
                  !bad &&
                  !classificationPending(point.date)
                )
                  value = 0;
                return {
                  ...point,
                  value,
                };
              }),
            ]),
          ),
        }),
        source_classification_ids: JSON.stringify(projection.source_classification_ids),
        analyzer_version: analytics.ai_referral_analyzer_version,
        formula_version: analytics.ai_referral_formula_version,
      };
      await trx
        .insertInto('ai_referrals_snapshots')
        .values({
          id: randomUUID(),
          workspace_id: task.workspace_id,
          project_id: projectId,
          window_start: window.start,
          window_end: window.end,
          granularity: window.granularity,
          created_at: new Date(),
          ...content,
        })
        .onConflict((conflict) =>
          conflict
            .columns(['project_id', 'window_start', 'window_end', 'granularity'])
            .doUpdateSet(content),
        )
        .execute();
    }
    await enqueueCoalesced(trx, {
      ...insightsRefresh,
      workspaceId: task.workspace_id,
      projectId,
    });
  });
};
